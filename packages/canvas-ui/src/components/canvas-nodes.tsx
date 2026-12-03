"use client";

import {
  Handle,
  Position,
  useConnection,
  type NodeProps,
  type NodeTypes,
} from "@xyflow/react";
import {
  AlertTriangle,
  Ban,
  Check,
  Clock,
  Copy,
  Download,
  FlaskConical,
  Layers,
  Link2,
  Loader2,
  Maximize2,
  MessagesSquare,
  Music,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  Upload,
} from "lucide-react";
import { useContext, useRef, useState } from "react";

import {
  CANVAS_NODE_IO,
  canConnectNodeTypes,
  isUploadNodeType,
  UPLOAD_NODE_ASSET,
  type CanvasGenNodeType,
  type CanvasIoType,
  type CanvasNodeDto,
  type CanvasNodeType,
  type CanvasUploadNodeType,
} from "@agent-test/canvas-schema";
import { Button } from "@agent-test/ui/button";
import { cn } from "@agent-test/ui/utils";

import type { CanvasMessages } from "../i18n/messages";
import { useCanvasT } from "../i18n/use-canvas-t";
import {
  AgentArrivalFx,
  AgentNodeFxContext,
  AgentWorkFx,
} from "./agent-activity";
import { useMediaAsset } from "../hooks/use-media-asset";
import { placeholderAspect } from "../lib/aigc-params";
import { knownAspect, rememberAspect } from "../lib/media-aspect";
import { useNodeUpload } from "../hooks/use-node-upload";
import {
  isSourceInFlight,
  upstreamOutputType,
  type NodeInputSource,
} from "../lib/node-io";
import {
  CanvasToolbar,
  CanvasToolbarButton,
  CanvasToolbarSeparator,
} from "./canvas-toolbar";
import { CanvasEditorContext } from "./flow-canvas";
import {
  NodeComposer,
  type ClipSource,
  type NodeBodyField,
} from "./node-composer";
import { NodeTitleField } from "./node-inline-field";
import { NodeMediaDialog } from "./node-media-dialog";
import { NodeAttachments } from "./node-attachments";
import {
  NodeGenerateButton,
  NodeModelControls,
  useActiveModel,
} from "./node-model-controls";
import { NODE_META, NodeTypeIcon } from "./node-meta";
import { VideoSequence } from "./video-sequence";

/** react-flow 节点 data 即后端 CanvasNodeDto。 */
type NodeData = CanvasNodeDto & Record<string, unknown>;

/**
 * 拖线过程中，本节点相对于「线从哪儿出发」的关系：
 * 起点自己 / 能接 / 接不了。用来在拖拽期直接把接不了的节点压暗——
 * 光靠 isValidConnection 拦截，用户要拖到才知道不行。
 */
type ConnectFit = "idle" | "self" | "valid" | "invalid";

/**
 * 订阅「当前是否在拖线、从哪个节点的哪种端口出发」。
 *
 * 只取一个字符串而不是整个 connection 对象：connection 里带鼠标坐标，每一帧都变，
 * 直接订阅会让画布上每个节点都按帧重渲染。
 */
function useConnectFit(nodeId: string, nodeType: CanvasNodeType): ConnectFit {
  const from = useConnection((c) =>
    c.inProgress && c.fromNode
      ? `${c.fromNode.id}|${c.fromNode.type}|${c.fromHandle?.type ?? "source"}`
      : null,
  );
  if (!from) return "idle";
  const [id, type, handle] = from.split("|");
  if (id === nodeId) return "self";
  const source = handle === "source" ? (type as CanvasNodeType) : nodeType;
  const target = handle === "source" ? nodeType : (type as CanvasNodeType);
  return canConnectNodeTypes(source, target) ? "valid" : "invalid";
}

/**
 * 节点外壳：所有类型共用同一套骨架，只有「有没有主视觉」这一处差别。
 *
 * 结构自上而下固定为
 *   [标题行]（在卡片**外**的上方）身份色类型图标 + 标题（点一下就地改）+ 保存指示，
 *            hover 时操作药丸绝对定位盖在标题上
 *   [主视觉]（媒体节点出图/出片时才有）
 *   [正文] 文本节点是正文，媒体节点是这次会用的提示词
 *   [状态条] 未就绪 / 排队 / 生成中 / 失败 —— 一行说清，不再用整块灰色占位撑高卡片
 *   [关联输入]
 *
 * 标题为什么在卡外：出片后的媒体卡卡面只剩画面（mediaOnly），卡里没有标题的位置——
 * 而每个节点都该有名字。放到上方那行，四类节点的标题就在同一个地方、同一套改法。
 *
 * 之所以要统一：早先文本节点把类型压成 11px 灰字放最上面，媒体节点却把类型做成浮在封面上的
 * 深色胶囊，同一张画布上两套语言；而「还没生成」时那块 128px 的纯灰占位块信息量为零，
 * 几十个节点铺开就是几十个空洞。现在没有产出就不占那块高度。
 */
function NodeShell({
  nodeId,
  nodeType,
  selected,
  dragging,
  label,
  body,
  attachments,
  clips,
  modelControls,
  composerMeta,
  composerAction,
  hero,
  mediaOnly,
  heroActions,
  status,
  footer,
  children,
  hasTarget,
  hasSource,
}: {
  nodeId: string;
  nodeType: CanvasNodeType;
  /** react-flow 选中态：决定编辑浮窗是否浮出 */
  selected: boolean;
  /** 正在拖拽：拖动期间隐藏浮窗 */
  dragging: boolean;
  label: string;
  /** composer 里的可编辑提示词（生成节点的 prompt） */
  body?: NodeBodyField;
  /** composer 提示词上方的附件栏（生成节点的上游素材） */
  attachments?: React.ReactNode;
  /** composer 里的待拼接视频序列（video_concat 专有） */
  clips?: ClipSource[];
  /** composer 里的模型区（生成节点专有）：选模型 / 选档位 */
  modelControls?: React.ReactNode;
  /** composer 参数条上的补充胶囊（上游来源摘要） */
  composerMeta?: React.ReactNode;
  /** composer 参数条右端的主操作（生成节点的 Generate） */
  composerAction?: React.ReactNode;
  /** 主视觉：出图/出片或生成中的骨架；没有产出时不传，卡片就不占那块高度 */
  hero?: React.ReactNode;
  /**
   * 出片之后卡面只留画面：标题、提示词、来源摘要一概不上卡。
   * 画面本身已经把"这是什么"说清楚了，再压三行字只会让一屏铺开的卡片糊成一片；
   * 那些信息点开编辑面板就有（同类画布一致的做法）。
   */
  mediaOnly?: boolean;
  /** 主视觉专属的悬浮操作（看大图 / 下载），排在通用操作左边 */
  heroActions?: React.ReactNode;
  /** 状态条：未就绪 / 排队 / 生成中 / 失败 */
  status?: React.ReactNode;
  /** 卡片最后一行的注脚（上游摘要）——永远排在状态条之后 */
  footer?: React.ReactNode;
  children?: React.ReactNode;
  hasTarget?: boolean;
  hasSource?: boolean;
}) {
  const t = useCanvasT();
  const meta = NODE_META[nodeType];
  const fit = useConnectFit(nodeId, nodeType);
  // 被「加入对话」圈中的节点：卡片描一圈主色，标签行左侧多一枚对话角标——
  // agent 这一轮只看得到这些节点，得让人一眼认出是哪几张
  const { focusedNodeIds, selectedCount, readOnly, multiSelecting, groupSelect } =
    useContext(CanvasEditorContext);
  const focused = focusedNodeIds.has(nodeId);
  // agent 刚对这个节点做了事（新建 / 更新 / 接线）：动画期间有值，演完自动清掉
  const agentFx = useContext(AgentNodeFxContext).get(nodeId);
  // 单选中的节点才进入可编辑态：标题就地可改，提示词面板浮出。
  // 两种情况不进：多选手势进行中（框到第一个节点时面板就弹出来挡路），
  // 以及选区是「按组选的」（那一个是被挑进组里的，该出多选工具条）。
  const single =
    selected && selectedCount <= 1 && !multiSelecting && !groupSelect;

  return (
    <>
    <div
      className={cn(
        "canvas-node group/node w-64 rounded-lg border border-border bg-card text-card-foreground",
        agentFx?.kind === "arrive" && "canvas-node--arriving",
        // 拖线中：接不了的节点整体压暗、能接的描一圈自己的端口色，
        // 于是「这根线能落在哪」在松手之前就看得见
        fit === "invalid" && "canvas-node--muted",
        fit === "valid" && "canvas-node--eligible",
        focused && "canvas-node--focused",
      )}
      // 内联设置 CSS 自定义属性 --tone；CSSProperties 不含自定义属性键，故就近断言（安全：仅注入颜色变量）
      style={{ "--tone": meta.tone } as React.CSSProperties}
    >
      {/* 选中时浮出的提示词面板（运行期不显示，见 NodeComposer）。
          触屏没有 hover，操作组改由面板（底部抽屉）承载，故一并传进去 */}
      <NodeComposer
        nodeId={nodeId}
        nodeType={nodeType}
        // 多选时不弹单节点面板：每个选中的节点都弹一个会糊满画布，
        // 这时该出现的是那条多选工具条（见 SelectionToolbar）
        selected={single}
        dragging={dragging}
        body={body}
        attachments={attachments}
        clips={clips}
        model={modelControls}
        meta={composerMeta}
        action={composerAction}
        actions={<NodeActions nodeId={nodeId} extra={heroActions} plain />}
      />

      {/* 卡片外的上方一行：类型图标 + **标题**（点一下就地改），操作组 hover 才浮出、
          绝对定位盖在标题上。卡面因此只留内容本身——这是同类画布（Flora、即梦）的共同做法。
          标题放这儿而不是卡里：出片后的媒体卡卡面只剩画面，卡里没有它的位置。 */}
      <div className="canvas-node__above">
        <NodeTypeIcon type={nodeType} />
        <NodeTitleField
          nodeId={nodeId}
          value={label}
          placeholder={t.nodeType[nodeType]}
          editable={!readOnly}
        />
        {focused && (
          <span className="canvas-node__focus-tag" title={t.node.inChatTitle}>
            <MessagesSquare className="size-2.5" aria-hidden />
            {t.node.inChat}
          </span>
        )}
        <SaveIndicator nodeId={nodeId} />
        <NodeActions nodeId={nodeId} extra={heroActions} />
      </div>

      {hasTarget && (
        <PlusHandle nodeId={nodeId} kind="target" />
      )}

      {hero}

      {!mediaOnly && (
        <div className="flex flex-col gap-1.5 px-3 py-2.5">
          {children}
          {status}
          {footer}
        </div>
      )}

      {hasSource && <PlusHandle nodeId={nodeId} kind="source" />}
    </div>
    {/* 鼠标与发光方框放在卡片旁边而不是里面：卡片入场时自己被裁着揭开，放里面会一起被裁掉 */}
    {agentFx?.kind === "arrive" && <AgentArrivalFx color={agentFx.color} />}
    {/* key=seq：同一个节点接连被改时，每次都从头演一遍 */}
    {agentFx?.kind === "work" && (
      <AgentWorkFx
        key={agentFx.seq}
        nodeId={nodeId}
        seq={agentFx.seq}
        color={agentFx.color}
      />
    )}
    </>
  );
}

/**
 * 端口。一枚控件两种手势：
 *  - 拖出去   = 连线（react-flow 原生行为）
 *  - 原地点击 = 在这一侧接一个新节点（弹出按类型过滤的菜单，同拖到空白处那一个）
 *
 * 点击必须显式处理：零位移的按下-抬起不会走 react-flow 的连接流程，事件会冒泡成
 * 「点了节点」→ 只是把节点选中。用按下点与抬起点的位移判断是不是「点」，
 * 超过 4px 就认定用户在拖线，交回 react-flow，不弹菜单。
 */
function PlusHandle({
  nodeId,
  kind,
}: {
  nodeId: string;
  kind: "source" | "target";
}) {
  const { readOnly, openConnectMenu } = useContext(CanvasEditorContext);
  const down = useRef<{ x: number; y: number } | null>(null);
  return (
    <Handle
      type={kind}
      position={kind === "source" ? Position.Right : Position.Left}
      onPointerDown={(e) => {
        down.current = { x: e.clientX, y: e.clientY };
      }}
      onClick={(e) => {
        const from = down.current;
        down.current = null;
        if (readOnly || !from) return;
        if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4) return;
        e.stopPropagation(); // 别让这一下连带把节点选中、弹出编辑面板
        openConnectMenu({
          nodeId,
          direction: kind === "source" ? "downstream" : "upstream",
          clientX: e.clientX,
          clientY: e.clientY,
        });
      }}
    />
  );
}

/**
 * 节点的操作组（看大图 / 下载 | 复制 / 删除）。
 *
 * 位置在**卡片外的上方**而不是压在卡面右上角：卡片右上角正好是媒体主视觉的位置，
 * 一浮出来就遮住画面；同类产品（n8n / Flora / 即梦）都把它做成脱离卡片的一条浮动药丸。
 * 显隐纯 CSS（见 canvas.css .canvas-node__actions），不用 JS 判断断点——避免水合首帧的跳变。
 *
 * 药丸与按钮的样式/交互走 CanvasToolbar，与选区工具条（Add to chat 那条）同一套：
 * 两者停在同一个位置、做同一类事，长成两副样子只会让人以为它们不是一回事。
 *
 * 触屏没有 hover，改由编辑面板（底部抽屉）用 plain 形态承载。
 * 运行期（readOnly）只保留看图/下载这类只读操作，改结构的一律不渲染。
 */
function NodeActions({
  nodeId,
  extra,
  plain,
}: {
  nodeId: string;
  extra?: React.ReactNode;
  /** 平铺形态：不套药丸、不做 hover 显隐，供抽屉里直接摆一排 */
  plain?: boolean;
}) {
  const t = useCanvasT();
  const { readOnly, deleteNode, duplicateNode } =
    useContext(CanvasEditorContext);
  if (readOnly && !extra) return null;
  const structure = !readOnly && (
    <>
      <CanvasToolbarButton
        label={t.actions.duplicate}
        icon={<Copy className="size-3.5" />}
        onClick={() => duplicateNode(nodeId)}
      />
      <CanvasToolbarButton
        label={t.actions.delete}
        icon={<Trash2 className="size-3.5" />}
        danger
        onClick={() => deleteNode(nodeId)}
      />
    </>
  );
  const items = (
    <>
      {extra}
      {/* 看图类与改结构类之间划一道：误点删除的代价比误点下载大得多 */}
      {extra && structure && <CanvasToolbarSeparator />}
      {structure}
    </>
  );
  if (plain) {
    return <div className="nodrag flex items-center gap-0.5">{items}</div>;
  }
  return <CanvasToolbar className="canvas-node__actions">{items}</CanvasToolbar>;
}

/**
 * 这个节点自己的保存进度。画布左上角那枚是全局聚合的，看不出「刚才改的是哪张卡」，
 * 所以在类型行末尾补一枚——只在保存中/失败时出现，成功后短暂显示一个勾再消失。
 */
function SaveIndicator({ nodeId }: { nodeId: string }) {
  const t = useCanvasT();
  const { saveStates } = useContext(CanvasEditorContext);
  const state = saveStates[nodeId];
  if (!state) return null;
  if (state === "saving") {
    return (
      <span className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground">
        <Loader2 className="size-3 animate-spin" aria-hidden />
        {t.node.saving}
      </span>
    );
  }
  if (state === "saved") {
    return (
      <span className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground">
        <Check className="size-3" aria-hidden />
        {t.node.saved}
      </span>
    );
  }
  return (
    <span className="ml-auto flex items-center gap-1 text-[10px] text-destructive">
      <AlertTriangle className="size-3" aria-hidden />
      {t.node.notSaved}
    </span>
  );
}

/**
 * 状态条：一行说清这个节点此刻处在什么状态，必要时带一个能立刻按的按钮。
 * 只在「有话要说」时渲染——已经出图的节点不需要状态条，图本身就是状态。
 */
function StatusLine({
  icon,
  text,
  tone = "muted",
  action,
}: {
  icon?: React.ReactNode;
  text: string;
  tone?: "muted" | "danger";
  action?: { label: string; icon: React.ReactNode; onClick: () => void };
}) {
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 text-[11px]",
        tone === "danger" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {action && (
        <button
          type="button"
          className="nodrag flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 font-medium underline-offset-2 hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            action.onClick();
          }}
        >
          {action.icon}
          {action.label}
        </button>
      )}
    </span>
  );
}

/** 主视觉外框：只收上面两角（下面接卡片正文），加载中/生成中叠一层高光横扫。 */
function HeroFrame({
  busy,
  full,
  onZoom,
  children,
}: {
  busy?: boolean;
  /** 媒体独占整张卡：四角都圆 */
  full?: boolean;
  /** 双击看大图（单击留给「选中 → 出编辑面板」） */
  onZoom?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div
      className={cn("canvas-node__hero", full && "canvas-node__hero--full")}
      onDoubleClick={
        onZoom &&
        ((e) => {
          e.stopPropagation(); // 别冒泡到画布容器，那里不该再收到这次双击
          onZoom();
        })
      }
    >
      {busy && <span className="canvas-node__shimmer" aria-hidden />}
      {children}
    </div>
  );
}

/**
 * 生成中 / 排队中 / 资产在途的主视觉骨架：一块会扫光的占位。
 * 视频比图更宽，按各自常见比例占位，出片时高度跳变小一些。
 *
 * 「在跑」这件事交给扫光动画本身表达，不再另起一行文字——一屏几十张卡时，
 * 每张都顶着一句「Rendering video…」只是噪音。到底是在跑还是在排队，
 * 用角上一枚小标签区分就够了（排队要等前面跑完，与"已经在跑"是两回事，不能不分）。
 */
function HeroSkeleton({
  kind,
  state,
  runningLabel,
  full,
  aspect,
}: {
  kind: "image" | "video" | "audio";
  /** 不传 = 只是资产在途（已 done，正在拉 blob），不必标注 */
  state?: "generating" | "queued" | "paused";
  /** 「在跑」的措辞：生成说 Generating（缺省），拼接说 Merging */
  runningLabel?: string;
  /** 骨架就是卡面的全部（在跑时正文不渲染）：四角都要圆 */
  full?: boolean;
  /** 已知产物画幅（宽 / 高）时按它占位，与空态画框同形，开跑时卡片不跳；不传按类型的常见比例 */
  aspect?: number;
}) {
  const t = useCanvasT();
  return (
    // 暂停中不扫光：画面静止本身就在说「没在动」，角标再写明是暂停
    <HeroFrame busy={state !== "paused"} full={full}>
      <div
        className={cn(
          !aspect &&
            (kind === "video"
              ? "aspect-video"
              : kind === "audio"
                ? "h-20"
                : "aspect-[4/3]"),
          // 骨架一律铺与空态画框一样的弱化底：在跑时画框占满整卡（canvas-node__hero--full 是透明底），
          // 没有这层底，扫光只是白卡上一道几乎看不见的高光，生成中看上去就像什么都没发生
          "bg-muted",
        )}
        style={aspect ? { aspectRatio: aspect } : undefined}
      />
      {state && (
        <BusyBadge state={state} runningLabel={runningLabel ?? t.status.generating} />
      )}
    </HeroFrame>
  );
}

/** 骨架角上的状态角标：转圈=在跑，钟=在排队，暂停符=已暂停。与序列预览的段数角标同一套形态。 */
function BusyBadge({
  state,
  runningLabel,
}: {
  state: "generating" | "queued" | "paused";
  runningLabel: string;
}) {
  const t = useCanvasT();
  return (
    <span className="pointer-events-none absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-full bg-foreground/75 px-1.5 py-0.5 text-[10px] text-background">
      {state === "generating" ? (
        <Loader2 className="size-2.5 animate-spin" aria-hidden />
      ) : state === "queued" ? (
        <Clock className="size-2.5" aria-hidden />
      ) : (
        <Pause className="size-2.5" aria-hidden />
      )}
      {state === "generating"
        ? runningLabel
        : state === "queued"
          ? t.status.queued
          : t.status.paused}
    </span>
  );
}

/** 拼接面板里一段素材的状态：已有视频不标；没有的说清卡在哪（上传节点是没传文件） */
function clipState(s: NodeInputSource, t: CanvasMessages): string | null {
  if (s.outputs.some((o) => o.type === "video")) return null;
  if (isUploadNodeType(s.nodeType)) return t.status.noFileYet;
  switch (s.mediaStatus) {
    case "queued":
      return t.status.queued;
    case "generating":
      return s.nodeType === "video_concat" ? t.status.merging : t.status.generating;
    case "paused":
      return t.status.paused;
    case "failed":
      return t.status.failed;
    case "cancelled":
      return t.status.cancelled;
    default:
      return t.status.notGenerated;
  }
}

/**
 * 卡片悬停操作组里的暂停 / 继续：连同它的下游一起（下游在等它，单独停它只会让下游干等到超时）。
 * 已提交给模型的停不下来，点了会提示一句。agent 运行中也给——生成多半就是 agent 触发的。
 */
function MediaControlButton({
  nodeId,
  status,
}: {
  nodeId: string;
  status: string | null;
}) {
  const t = useCanvasT();
  const { pauseMedia, resumeMedia } = useContext(CanvasEditorContext);
  if (status === "queued" || status === "generating") {
    return (
      <CanvasToolbarButton
        label={t.actions.pauseWithDownstream}
        icon={<Pause className="size-3.5" />}
        onClick={() => pauseMedia(nodeId)}
      />
    );
  }
  if (status === "paused") {
    return (
      <CanvasToolbarButton
        label={t.actions.resumeWithDownstream}
        icon={<Play className="size-3.5" />}
        onClick={() => resumeMedia(nodeId)}
      />
    );
  }
  return null;
}

/**
 * 还没有产物时的主视觉：先按将来产物的画幅摆出一块空画框（无从得知就 16:9），中间是节点类型图标。
 * 卡片从一开始就是成品的形状，出图 / 出片时原地接替，不会忽高忽低。
 */
function HeroPlaceholder({
  type,
  aspect = 16 / 9,
  full,
  children,
}: {
  type: CanvasNodeType;
  /** 宽 / 高 */
  aspect?: number;
  /** 画框就是卡面的全部（下面没有正文）：四角都要圆 */
  full?: boolean;
  /** 图标下方的内容（上传节点的选择按钮） */
  children?: React.ReactNode;
}) {
  const { Icon } = NODE_META[type];
  return (
    <HeroFrame full={full}>
      <div
        className="flex flex-col items-center justify-center gap-2 bg-muted"
        style={{ aspectRatio: aspect }}
      >
        {/* 淡色只给图标：框里的按钮 / 说明文字要保持正常对比度 */}
        <Icon className="size-5 text-muted-foreground/60" aria-hidden />
        {children}
      </div>
    </HeroFrame>
  );
}

/**
 * 画框里的一句状态 + 可选按钮（失败 / 取消时的 Retry、可合成时的 Merge）。
 * 没有产物的卡片只留画框，需要说的话、能按的按钮都收进框里，不在卡片下面另起一行。
 */
function HeroNotice({
  icon,
  text,
  tone = "muted",
  action,
}: {
  icon?: React.ReactNode;
  text?: string;
  tone?: "muted" | "danger";
  action?: { label: string; icon: React.ReactNode; onClick: () => void };
}) {
  return (
    <div className="flex flex-col items-center gap-1.5 px-3 text-center">
      {text && (
        <span
          className={cn(
            "flex items-center gap-1 text-[11px]",
            tone === "danger" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {icon}
          {text}
        </span>
      )}
      {action && (
        <Button
          variant="outline"
          size="xs"
          className="nodrag"
          onClick={(e) => {
            e.stopPropagation(); // 别顺带把节点选中、弹出编辑面板
            action.onClick();
          }}
        >
          {action.icon}
          {action.label}
        </Button>
      )}
    </div>
  );
}

/** 资产拉不到（文件被清、鉴权过期）：说清楚并给重试，别停在永远转的圈上。 */
function HeroLoadError({ onRetry }: { onRetry: () => void }) {
  const t = useCanvasT();
  return (
    <HeroFrame>
      <div className="flex h-20 flex-col items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
        <AlertTriangle className="size-4" aria-hidden />
        <button
          type="button"
          className="nodrag flex items-center gap-1 font-medium underline-offset-2 hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            onRetry();
          }}
        >
          <RotateCcw className="size-3" aria-hidden />
          {t.node.previewFailedRetry}
        </button>
      </div>
    </HeroFrame>
  );
}

/** 没有画幅参数可依（上传素材 / 拼接成片）时的占位比例：与空画框同为 16:9，空 → 有的过程不变形 */
const FALLBACK_ASPECT = 16 / 9;

/**
 * 已出图/出片的主视觉：满宽、按素材自己的比例铺开，**不裁切**——用户判断"这张行不行"
 * 靠的就是构图，`object-cover` 会把竖图裁成一条带。
 *
 * 画框的比例在素材到手**之前**就定好（以前量过的真实比例 → 调用方给的画幅参数），
 * 素材在框里淡入；比例对不上时只在第一次加载时校正一次并记下来（lib/media-aspect），
 * 之后再打开画布卡片从头到尾同一个形状。加载期间框里是与骨架相同的弱化底 + 扫光，
 * 不露出 img 的 alt 文字，也没有 <video> 默认 300×150 的黑框。
 *
 * 视频在卡上只当静帧看（不给 controls）——小卡上的进度条既难点、又会跟拖拽抢手势，
 * 要播放点开灯箱。
 */
function HeroMedia({
  url,
  versionId,
  aspect,
  kind,
  title,
  onZoom,
  mock = false,
}: {
  url: string;
  /** 产物版本 id：真实画幅按它记在本机（理论上出片必有；没有就只是不记） */
  versionId: string | null;
  /** 没量过真实画幅时的占位比例（宽 / 高） */
  aspect: number;
  kind: "image" | "video";
  title: string;
  onZoom: () => void;
  /** 测试模式产出的占位素材：右下角挂「Mock」角标，免得和真实结果混淆 */
  mock?: boolean;
}) {
  const t = useCanvasT();
  // 量到的真实比例 / 是否就绪都跟着 url 记：同一张卡换了版本（重新生成）url 就变，自动作废，不用 effect 去重置
  const [measured, setMeasured] = useState<{ url: string; aspect: number } | null>(
    null,
  );
  const [readyUrl, setReadyUrl] = useState<string | null>(null);
  const box =
    measured?.url === url
      ? measured.aspect
      : (knownAspect(versionId) ?? aspect);
  const ready = readyUrl === url;

  const measure = (w: number, h: number) => {
    if (w > 0 && h > 0) {
      const real = w / h;
      if (versionId) rememberAspect(versionId, real);
      // 差不到 1% 就钉住当前框不改：免得为一两个像素的取整让卡片抖一下
      // （不钉的话下一次渲染会读到刚记下的真实值，照样抖）
      setMeasured({
        url,
        aspect: Math.abs(real - box) / box > 0.01 ? real : box,
      });
    }
  };

  const fill = cn(
    "pointer-events-none absolute inset-0 block size-full object-contain transition-opacity duration-300 ease-out motion-reduce:transition-none",
    ready ? "opacity-100" : "opacity-0",
  );
  return (
    <HeroFrame full busy={!ready} onZoom={onZoom}>
      <div className="relative bg-muted" style={{ aspectRatio: box }}>
        {kind === "image" ? (
          // 用原生 img：blob 源，不走任何框架的图片优化
          <img
            src={url}
            alt={title || t.node.generatedImageAlt}
            className={fill}
            onLoad={(e) => {
              measure(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight);
              setReadyUrl(url);
            }}
            // 解码失败也别一直扫光：露出浏览器的破图标记，至少看得出是坏了
            onError={() => setReadyUrl(url)}
          />
        ) : (
          <video
            // #t=0.001：让浏览器在 preload=metadata 下也定位并画出首帧（Safari 默认不画，卡面会是一块空底）
            src={`${url}#t=0.001`}
            muted
            playsInline
            preload="metadata"
            // 拿到尺寸就定框，首帧真画出来了才淡入、停扫光：只有元数据时画面还是空的
            onLoadedMetadata={(e) =>
              measure(e.currentTarget.videoWidth, e.currentTarget.videoHeight)
            }
            onLoadedData={() => setReadyUrl(url)}
            onError={() => setReadyUrl(url)}
            className={fill}
          />
        )}
      </div>
      {mock && <MockBadge />}
    </HeroFrame>
  );
}

/** 「Mock」角标：与标题栏的 Mock 开关同一套警示色语言（淡底描边 + 染色图标、文字正文色）。 */
function MockBadge() {
  const t = useCanvasT();
  return (
    <span className="pointer-events-none absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-full border border-warning/60 bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
      <FlaskConical className="size-2.5 text-warning" aria-hidden />
      {t.node.mock}
    </span>
  );
}

/** blob mime → 下载文件名后缀。拿不到 mime 时按类型给个合理缺省。 */
function extFor(mime: string, kind: "image" | "video" | "audio"): string {
  if (kind === "audio") {
    if (mime.includes("mpeg")) return "mp3";
    if (mime.includes("wav")) return "wav";
    return "m4a";
  }
  if (mime.includes("jpeg")) return "jpg";
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("mp4")) return "mp4";
  return kind === "video" ? "mp4" : "png";
}

/** 生成节点卡面上的提示词摘要——就是这个节点自己的 prompt 字段。 */
function NodePrompt({ prompt }: { prompt: string }) {
  if (!prompt) return null;
  return (
    <p className="line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
      {prompt}
    </p>
  );
}

/**
 * 卡片底部的关联输入摘要：这个节点由哪几路上游喂进来。
 * 按 output 类型计数；上游还没就绪的（正文为空 / 尚未生成）单独记为 waiting，
 * 因为触发生成时它们不会被引用——这一点光看连线是看不出来的。
 */
function summarizeInputs(
  inputs: NodeInputSource[],
  t: CanvasMessages,
): string | null {
  if (inputs.length === 0) return null;

  const counts = new Map<CanvasIoType, number>();
  let waiting = 0;
  for (const s of inputs) {
    if (s.outputs.length === 0) {
      waiting++;
      continue;
    }
    for (const o of s.outputs) {
      counts.set(o.type, (counts.get(o.type) ?? 0) + 1);
    }
  }

  const parts = [...counts].map(([type, count]) => ({ type, count }));
  return t.inputs.summary(parts, waiting);
}

function InputSummary({ inputs }: { inputs: NodeInputSource[] }) {
  const t = useCanvasT();
  const summary = summarizeInputs(inputs, t);
  if (!summary) return null;
  return (
    <span className="canvas-node__inputs">
      <span className="truncate">{summary}</span>
    </span>
  );
}

/** 音频的主视觉：没有画面可看，放文件名 + 一条播放器。 */
function AudioHero({ url, title }: { url: string; title: string }) {
  return (
    <HeroFrame full>
      <div className="flex flex-col gap-2 p-3">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Music className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{title}</span>
        </span>
        {/* nodrag：拖进度条时别变成拖卡片 */}
        <audio
          src={url}
          controls
          preload="metadata"
          className="nodrag h-8 w-full"
        />
      </div>
    </HeroFrame>
  );
}

/**
 * 上传节点（图片 / 视频 / 音频共用一套）：用户自带的素材，传完即可连给下游作参考。
 *
 * 文件挂在节点上（后端落一个上传版本，与生成节点同走 mediaGenerationId），所以传完后的形态
 * 与生成节点出片一致：卡面只剩画面、双击看大图、可下载；音频没有画面，主视觉换成播放器。
 * 重传 = 换一个新文件（旧的不删，只是不再挂在这张卡上）。
 *
 * 没文件时卡上一枚「选文件」，也可以直接把文件拖到卡上；上传中骨架扫光 + 角标写进度。
 * 运行期（readOnly）不让传：那时 agent 是唯一写者，服务端也会拒。
 */
function UploadNode({
  data,
  selected,
  dragging,
  nodeType,
}: {
  data: NodeData;
  selected: boolean;
  dragging: boolean;
  nodeType: CanvasUploadNodeType;
}) {
  const t = useCanvasT();
  const { readOnly, uploadNodeFile } = useContext(CanvasEditorContext);
  const kind = UPLOAD_NODE_ASSET[nodeType];
  const upload = useNodeUpload(
    data.id,
    nodeType,
    data.mediaVersionId,
    uploadNodeFile,
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const [zoom, setZoom] = useState(false);
  const [dropping, setDropping] = useState(false);
  const title = data.label?.trim() || t.nodeType[nodeType];

  const done = data.mediaStatus === "done" && !!data.mediaVersionId;
  const asset = useMediaAsset(done ? data.mediaVersionId : null);
  const uploading = upload.isUploading;
  const canUpload = !readOnly && !uploading;

  const pick = () => inputRef.current?.click();
  const download = () => {
    if (asset.status !== "ready") return;
    const a = document.createElement("a");
    a.href = asset.url;
    // 标题缺省就是原始文件名（已带后缀）；改过名的再补一个
    a.download = /\.[a-z0-9]{2,4}$/i.test(title)
      ? title
      : `${title}.${extFor(asset.mime, kind)}`;
    a.click();
  };

  let hero: React.ReactNode = null;
  if (uploading) {
    // 接口已返回、等节点数据换版本的那一小段按 100% 显示
    const progress =
      upload.state.status === "uploading" ? upload.state.progress : 1;
    hero = (
      <HeroSkeleton
        kind={kind}
        state="generating"
        runningLabel={t.upload.uploading(Math.round(progress * 100))}
        full
        aspect={16 / 9}
      />
    );
  } else if (done) {
    hero =
      asset.status === "ready" ? (
        kind === "audio" ? (
          <AudioHero url={asset.url} title={title} />
        ) : (
          <HeroMedia
            url={asset.url}
            versionId={data.mediaVersionId}
            aspect={FALLBACK_ASPECT}
            kind={kind}
            title={title}
            onZoom={() => setZoom(true)}
          />
        )
      ) : asset.status === "error" ? (
        <HeroLoadError onRetry={asset.retry} />
      ) : (
        // 资产在途：卡面只留骨架、形状与出片后一致（量过就按真实比例，没量过 16:9）
        <HeroSkeleton
          kind={kind}
          full
          aspect={
            kind === "audio"
              ? undefined
              : (knownAspect(data.mediaVersionId) ?? FALLBACK_ASPECT)
          }
        />
      );
  }

  const heroActions =
    asset.status === "ready" ? (
      <>
        {kind !== "audio" && (
          <CanvasToolbarButton
            label={kind === "video" ? t.actions.playFullSize : t.actions.viewFullSize}
            icon={<Maximize2 className="size-3.5" />}
            onClick={() => setZoom(true)}
          />
        )}
        <CanvasToolbarButton
          label={t.actions.download}
          icon={<Download className="size-3.5" />}
          onClick={download}
        />
        {canUpload && (
          <CanvasToolbarButton
            label={t.actions.replaceFile}
            icon={<Upload className="size-3.5" />}
            onClick={pick}
          />
        )}
      </>
    ) : null;

  let status: React.ReactNode = null;
  if (upload.state.status === "error") {
    status = (
      <StatusLine
        icon={<AlertTriangle className="size-3" aria-hidden />}
        tone="danger"
        text={upload.state.message}
        action={{
          label: t.actions.retry,
          icon: <RotateCcw className="size-3" aria-hidden />,
          onClick: upload.retry,
        }}
      />
    );
  } else if (!done && !uploading && readOnly) {
    status = <StatusLine text={t.upload.noneYet(t.ioType[kind])} />;
  }

  // 还没文件：16:9 空画框，选择按钮放在框里（整张卡就是拖放区）；下面没有状态条时画框独占卡面
  const empty = !done && !uploading;
  if (empty) {
    hero = (
      <HeroPlaceholder type={nodeType} full={!status}>
        {!readOnly && (
          <div className="flex flex-col items-center gap-1">
            <Button
              variant="outline"
              size="xs"
              className="nodrag"
              onClick={(e) => {
                e.stopPropagation(); // 别顺带把节点选中、弹出编辑面板
                pick();
              }}
            >
              <Upload className="size-3" aria-hidden />
              {t.upload.choose(t.ioType[kind])}
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {t.upload.orDrop}
            </span>
          </div>
        )}
      </HeroPlaceholder>
    );
  }

  return (
    <div
      // 拖文件到卡上即上传：只认带文件的拖拽，拖动卡片本身不经过这里
      onDragOver={(e) => {
        if (!canUpload || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        setDropping(false);
        const file = e.dataTransfer.files[0];
        if (!canUpload || !file) return;
        e.preventDefault();
        upload.start(file);
      }}
      className={cn("rounded-lg", dropping && "ring-2 ring-ring")}
    >
      <NodeShell
        nodeId={data.id}
        nodeType={nodeType}
        selected={selected}
        dragging={dragging}
        label={data.label ?? ""}
        mediaOnly={
          // 资产在途也只留画面位（骨架）：不先露出标题 / 状态再在出片时收起
          (done && asset.status !== "error") || uploading || (empty && !status)
        }
        hero={hero}
        heroActions={heroActions}
        status={status}
        hasSource
      />
      <input
        ref={inputRef}
        type="file"
        accept={upload.accept}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload.start(file);
          // 清空值：同一个文件还能再选一次（重传 / 失败后重选）
          e.target.value = "";
        }}
      />
      {/* 灯箱挂在 NodeShell 外面，理由同 MediaGenNode */}
      {asset.status === "ready" && kind !== "audio" && (
        <NodeMediaDialog
          open={zoom}
          onOpenChange={setZoom}
          url={asset.url}
          kind={kind}
          title={title}
          onDownload={download}
        />
      )}
    </div>
  );
}

function ImageUploadNode({ data, selected, dragging }: NodeProps) {
  return (
    <UploadNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="image_upload"
    />
  );
}

function VideoUploadNode({ data, selected, dragging }: NodeProps) {
  return (
    <UploadNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="video_upload"
    />
  );
}

function AudioUploadNode({ data, selected, dragging }: NodeProps) {
  return (
    <UploadNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="audio_upload"
    />
  );
}

/** 音频生成节点没出片时的占位框：没有画面，给一条扁的框（宽 / 高） */
const AUDIO_PLACEHOLDER_ASPECT = 4;

/**
 * 生图 / 生视频 / 生音频节点共用一套实现——差别只有类型、素材种类与占位比例；
 * 音频没有画面：出片后是一条播放器（同上传音频），没有「看大图」。
 *
 * 状态语言（按 mediaStatus）：出片即以片为主，没出片就一行状态条说清卡在哪一步，
 * 失败时给「Retry」直接重发同一版（沿用上一版的提示词与参考图，见后端 regenerate）。
 */
function MediaGenNode({
  data,
  selected,
  dragging,
  nodeType,
  kind,
}: {
  data: NodeData;
  selected: boolean;
  dragging: boolean;
  nodeType: CanvasGenNodeType;
  kind: CanvasIoType;
}) {
  const t = useCanvasT();
  const { resolveInputs, retryMedia, readOnly } =
    useContext(CanvasEditorContext);
  const inputs = resolveInputs(data.id);
  // 上游各路这次会不会提交（按所选模型的素材上限算），附件栏据此标序号 / 压淡
  const { references, resolved } = useActiveModel(
    data.id,
    kind,
    data.mediaChannel,
    data.mediaModel,
    data.mediaParams,
  );
  // 空态 / 骨架按当前生效的画幅占位（没有画幅这一维或自适应时 16:9）。
  // 模型目录还没拉到时先用节点自己存的画幅：否则一打开画布，卡片先按 16:9 摆、目录到了再变形
  const aspect =
    kind === "audio"
      ? AUDIO_PLACEHOLDER_ASPECT
      : placeholderAspect(
          resolved?.values.aspect_ratio ?? data.mediaParams?.aspect_ratio,
        );
  // 骨架的占位：音频用骨架自己的固定高度（不按比例），与出片后的播放器差不多高
  const skeletonAspect = kind === "audio" ? undefined : aspect;
  // 提示词是这个节点自己的字段（入边只提供参考图）
  const prompt = data.prompt?.trim() ?? "";
  const title = data.label?.trim() || t.nodeType[nodeType];
  const [zoom, setZoom] = useState(false);

  // 资产在本层取：主视觉与右上角的「看大图 / 下载」都要用同一份 blob URL，
  // 分头各取会拉两遍。未 done 时传 null，hook 不发请求。
  const done = data.mediaStatus === "done" && !!data.mediaVersionId;
  const asset = useMediaAsset(done ? data.mediaVersionId : null);

  const download = () => {
    if (asset.status !== "ready") return;
    const a = document.createElement("a");
    a.href = asset.url;
    a.download = `${title}.${extFor(asset.mime, kind)}`;
    a.click();
  };

  // 卡面只留画面的两种情形：出片且资产就绪，以及**正在跑**。
  // 在跑时同样只留骨架 + 角标——标题与提示词在这时候帮不上忙，
  // 一屏几十张卡各顶三行字，反而看不出哪几张在动。要看内容点开面板。
  const busyNow =
    data.mediaStatus === "generating" || data.mediaStatus === "queued";
  // 没出片的一律只留画框（失败 / 取消的提示与 Retry 收进框里）——提示词点开面板就有
  const failedNow =
    data.mediaStatus === "failed" || data.mediaStatus === "cancelled";
  // 资产在途同样只留画面位：先露出标题 / 提示词、出片时再收起，卡片会先高后矮地跳一下
  const mediaOnly = !(done && asset.status === "error");
  // 出片后的画框比例：这个版本量过真实比例就用它，否则按画幅参数
  const resultAspect =
    kind === "audio"
      ? undefined
      : (done && knownAspect(data.mediaVersionId)) || aspect;

  let hero: React.ReactNode = null;
  if (done) {
    hero =
      asset.status === "ready" ? (
        kind === "audio" ? (
          <AudioHero url={asset.url} title={title} />
        ) : (
          <HeroMedia
            url={asset.url}
            versionId={data.mediaVersionId}
            aspect={aspect}
            kind={kind}
            title={title}
            onZoom={() => setZoom(true)}
            mock={data.mediaMock}
          />
        )
      ) : asset.status === "error" ? (
        <HeroLoadError onRetry={asset.retry} />
      ) : (
        <HeroSkeleton kind={kind} full aspect={resultAspect} />
      );
  } else if (
    data.mediaStatus === "generating" ||
    data.mediaStatus === "queued"
  ) {
    // 排队中同样出骨架：队列并发有限，后面的任务要等前面跑完，
    // 不给占位的话这些节点看起来像根本没被触发。两者靠骨架上的角标区分。
    hero = (
      <HeroSkeleton
        kind={kind}
        state={data.mediaStatus}
        full
        aspect={skeletonAspect}
      />
    );
  } else if (data.mediaStatus === "paused") {
    hero = (
      <HeroSkeleton kind={kind} state="paused" full aspect={skeletonAspect} />
    );
  } else {
    // 没出过片（或失败 / 取消）：按当前画幅摆一块空画框；失败 / 取消时框里给一句状态和 Retry
    const cancelled = data.mediaStatus === "cancelled";
    hero = (
      <HeroPlaceholder type={nodeType} aspect={aspect} full>
        {failedNow && (
          <HeroNotice
            // cancelled = 用户停止：不是错误，用中性色，但同样可以重试
            icon={
              cancelled ? (
                <Ban className="size-3" aria-hidden />
              ) : (
                <AlertTriangle className="size-3" aria-hidden />
              )
            }
            tone={cancelled ? "muted" : "danger"}
            text={cancelled ? t.status.renderCancelled : t.status.renderFailed}
            action={
              readOnly || !data.mediaGenerationId
                ? undefined
                : {
                    label: t.actions.retry,
                    icon: <RotateCcw className="size-3" aria-hidden />,
                    onClick: () =>
                      retryMedia(data.mediaGenerationId as string),
                  }
            }
          />
        )}
      </HeroPlaceholder>
    );
  }

  const heroActions = (
    <>
      <MediaControlButton nodeId={data.id} status={data.mediaStatus} />
      {asset.status === "ready" && (
        <>
          {kind !== "audio" && (
            <CanvasToolbarButton
              label={kind === "video" ? t.actions.playFullSize : t.actions.viewFullSize}
              icon={<Maximize2 className="size-3.5" />}
              onClick={() => setZoom(true)}
            />
          )}
          <CanvasToolbarButton
            label={t.actions.download}
            icon={<Download className="size-3.5" />}
            onClick={download}
          />
        </>
      )}
    </>
  );

  const shell = (
    <NodeShell
      nodeId={data.id}
      nodeType={nodeType}
      selected={selected}
      dragging={dragging}
      label={data.label ?? ""}
      // 提示词就地可编辑——它是这个节点自己的字段，不必再去别的卡上改
      body={{
        field: "prompt",
        value: data.prompt ?? "",
        placeholder:
          kind === "audio"
            ? t.composer.audioPromptPlaceholder
            : t.composer.promptPlaceholder,
      }}
      // 模型区紧跟提示词：确认了"用什么料"，接着是"用哪个模型出"；"出"（Generate）落在底栏右端
      modelControls={
        <NodeModelControls
          nodeId={data.id}
          mediaType={kind}
          channel={data.mediaChannel}
          model={data.mediaModel}
          params={data.mediaParams}
        />
      }
      composerAction={
        <NodeGenerateButton
          nodeId={data.id}
          mediaType={kind}
          channel={data.mediaChannel}
          model={data.mediaModel}
          params={data.mediaParams}
          hasGeneration={!!data.mediaGenerationId}
          busy={busyNow}
        />
      }
      // 上游素材以附件栏的形式排在提示词上方（取代参数条上的「From …」摘要胶囊——
      // 同一份信息出现两遍，且附件栏能直接看到素材、点了能跳过去）
      attachments={<NodeAttachments inputs={inputs} fates={references} />}
      mediaOnly={mediaOnly}
      hero={hero}
      heroActions={heroActions}
      footer={<InputSummary inputs={inputs} />}
      hasTarget
      hasSource
    >
      <NodePrompt prompt={prompt} />
    </NodeShell>
  );

  return (
    <>
      {shell}
      {/* 灯箱挂在 NodeShell **外面**：卡面只剩画面时（mediaOnly）壳内的正文整段不渲染，
          放在里面会连它一起被跳过——表现为双击与「看大图」都没反应。
          它本身走 Portal 渲染到 body，挂在哪一层都不影响显示。 */}
      {asset.status === "ready" && kind !== "audio" && (
        <NodeMediaDialog
          open={zoom}
          onOpenChange={setZoom}
          url={asset.url}
          kind={kind}
          title={title}
          onDownload={download}
        />
      )}
    </>
  );
}

function ImageGenNode({ data, selected, dragging }: NodeProps) {
  return (
    <MediaGenNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="image_gen"
      kind="image"
    />
  );
}

function VideoGenNode({ data, selected, dragging }: NodeProps) {
  return (
    <MediaGenNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="video_gen"
      kind="video"
    />
  );
}

function AudioGenNode({ data, selected, dragging }: NodeProps) {
  return (
    <MediaGenNode
      data={data as NodeData}
      selected={!!selected}
      dragging={!!dragging}
      nodeType="audio_gen"
      kind="audio"
    />
  );
}

/**
 * 视频拼接节点：把多段上游视频按入边顺序接成一条。
 *
 * 与生成节点的差别只有两处——素材来自上游视频而不是提示词，触发的是本地 ffmpeg 而不是模型；
 * 因此产物同样是一个 MediaVersion，出片后的形态（只剩画面、双击看大图、可作下游输入）
 * 与 video_gen 完全一致，这里复用同一套壳。
 *
 * 合成**不自动发生**：连上视频先给连续预览（悬停即按顺序播完），确认顺序对了再按 Merge。
 * 合成是要花时间的异步任务，和生成一样不该在连线的瞬间就替用户决定。
 */
function VideoConcatNode({ data, selected, dragging }: NodeProps) {
  const d = data as NodeData;
  const t = useCanvasT();
  const { resolveInputs, mergeVideo, readOnly } =
    useContext(CanvasEditorContext);
  const inputs = resolveInputs(d.id);
  const [zoom, setZoom] = useState(false);

  // 上游视频（按入边顺序）——顺序与后端 collectVideoSources 同源，预览与合成结果一致
  const clips = inputs.flatMap((s) =>
    s.outputs.filter((o) => o.type === "video").map((o) => o.content),
  );
  // 还在排队 / 生成的上游视频也算一段：可以先按 Merge，服务端等它们出片再拼（同后端 collectVideoSources）
  const pendingClips = inputs.filter(
    (s) => isSourceInFlight(s) && upstreamOutputType(s, ["video"]) === "video",
  ).length;
  // 连着、却既没产物也没在生成的视频上游：得先生成它们
  const missingClips = inputs.filter(
    (s) =>
      s.outputs.length === 0 &&
      !isSourceInFlight(s) &&
      CANVAS_NODE_IO[s.nodeType].outputs.includes("video"),
  ).length;
  const totalClips = clips.length + pendingClips;
  const title = d.label?.trim() || t.nodeType.video_concat;
  const done = d.mediaStatus === "done" && !!d.mediaVersionId;
  const asset = useMediaAsset(done ? d.mediaVersionId : null);
  const busyNow =
    d.mediaStatus === "generating" ||
    d.mediaStatus === "queued" ||
    // 暂停中与在跑同样处理：卡面只留骨架（角标写 Paused），不给 Merge
    d.mediaStatus === "paused";
  const merged = done && asset.status === "ready";
  // 成片资产在途：同样只留画面位（骨架），出片时原地接替
  const loadingResult = done && asset.status === "loading";
  const failedNow = d.mediaStatus === "failed" || d.mediaStatus === "cancelled";
  // 每段都有着落了才给 Merge：合成要花时间，不在连线的瞬间替用户决定
  const canMerge = missingClips === 0 && totalClips >= 2;
  // 还没有能预览的片段：卡面只留空画框（同生成节点），Retry / Merge 收进框里
  const placeholder = !done && !busyNow && clips.length === 0;
  // 同生成节点：合成完只留成片，合成中只留骨架 + 角标
  const mediaOnly = merged || loadingResult || busyNow || placeholder;

  const download = () => {
    if (asset.status !== "ready") return;
    const a = document.createElement("a");
    a.href = asset.url;
    a.download = `${title}.${extFor(asset.mime, "video")}`;
    a.click();
  };

  // 合成后放成片；没合成但有上游就放连续预览；都没有就放一块 16:9 的空画框——
  // 先把成片的形状摆出来，连上视频后预览原地接替，卡片不会忽高忽低
  const cancelled = d.mediaStatus === "cancelled";
  const retry = {
    label: t.actions.retry,
    icon: <RotateCcw className="size-3" aria-hidden />,
    onClick: () => mergeVideo(d.id),
  };
  const merge = {
    label: t.actions.merge,
    icon: <Layers className="size-3" aria-hidden />,
    onClick: () => mergeVideo(d.id),
  };
  let hero: React.ReactNode = (
    <HeroPlaceholder type="video_concat" full>
      {failedNow ? (
        <HeroNotice
          icon={
            cancelled ? (
              <Ban className="size-3" aria-hidden />
            ) : (
              <AlertTriangle className="size-3" aria-hidden />
            )
          }
          tone={cancelled ? "muted" : "danger"}
          text={cancelled ? t.status.mergeCancelled : t.status.mergeFailed}
          action={readOnly ? undefined : retry}
        />
      ) : (
        // 上游都还在生成（一段都没出片）也能先按：服务端等齐了再拼
        canMerge && !readOnly && <HeroNotice action={merge} />
      )}
    </HeroPlaceholder>
  );
  if (merged) {
    hero = (
      <HeroMedia
        url={asset.url}
        versionId={d.mediaVersionId}
        aspect={FALLBACK_ASPECT}
        kind="video"
        title={title}
        onZoom={() => setZoom(true)}
        mock={d.mediaMock}
      />
    );
  } else if (done) {
    hero =
      asset.status === "error" ? (
        <HeroLoadError onRetry={asset.retry} />
      ) : (
        <HeroSkeleton
          kind="video"
          full
          aspect={knownAspect(d.mediaVersionId) ?? FALLBACK_ASPECT}
        />
      );
  } else if (
    d.mediaStatus === "generating" ||
    d.mediaStatus === "queued" ||
    d.mediaStatus === "paused"
  ) {
    hero = (
      <HeroSkeleton
        kind="video"
        state={d.mediaStatus}
        runningLabel={t.status.merging}
        full
      />
    );
  } else if (clips.length > 0) {
    hero = (
      <HeroFrame>
        <VideoSequence clips={clips} />
      </HeroFrame>
    );
  }

  // 状态条只跟着片段预览出（预览占着画框，话只能写在下面）；在跑时不出
  // （否则会掉进末尾的分支，一边合成一边还给一个 Merge 按钮），空画框时话已收进框里
  let status: React.ReactNode = null;
  if (!done && !busyNow && !placeholder) {
    if (failedNow) {
      status = (
        <StatusLine
          icon={
            cancelled ? (
              <Ban className="size-3" aria-hidden />
            ) : (
              <AlertTriangle className="size-3" aria-hidden />
            )
          }
          tone={cancelled ? "muted" : "danger"}
          text={cancelled ? t.status.mergeCancelled : t.status.mergeFailed}
          action={readOnly ? undefined : retry}
        />
      );
    } else if (missingClips > 0) {
      // 连着却没生成的视频先点出来——此时「至少连两段」会误导（段数可能早就够了）
      status = (
        <StatusLine text={t.concat.generateUpstreamFirst(missingClips)} />
      );
    } else if (totalClips < 2) {
      status = (
        <StatusLine text={t.concat.connectAtLeastTwo(totalClips)} />
      );
    } else {
      status = (
        <StatusLine
          text={
            pendingClips > 0
              ? t.concat.stillGenerating(totalClips, pendingClips)
              : t.concat.hoverToPreview(clips.length)
          }
          action={readOnly ? undefined : merge}
        />
      );
    }
  }

  return (
    <>
      <NodeShell
        nodeId={d.id}
        nodeType="video_concat"
        selected={selected}
        dragging={dragging}
        label={d.label ?? ""}
        composerMeta={<InputsPill inputs={inputs} />}
        // 拼接节点没有提示词：面板里列的是待合成的视频序列（点一条跳到那个节点）
        // 列出所有连进来的视频类上游（含还没生成的），顺序就是拼接顺序
        clips={inputs
          .filter((s) => CANVAS_NODE_IO[s.nodeType].outputs.includes("video"))
          .map((s) => ({
            nodeId: s.nodeId,
            title: s.title,
            state: clipState(s, t),
          }))}
        hero={hero}
        heroActions={
          <>
            <MediaControlButton nodeId={d.id} status={d.mediaStatus} />
            {asset.status === "ready" && (
              <>
                <CanvasToolbarButton
                  label={t.actions.playFullSize}
                  icon={<Maximize2 className="size-3.5" />}
                  onClick={() => setZoom(true)}
                />
                <CanvasToolbarButton
                  label={t.actions.download}
                  icon={<Download className="size-3.5" />}
                  onClick={download}
                />
              </>
            )}
          </>
        }
        status={status}
        footer={<InputSummary inputs={inputs} />}
        mediaOnly={mediaOnly}
        hasTarget
        hasSource
      />
      {asset.status === "ready" && (
        <NodeMediaDialog
          open={zoom}
          onOpenChange={setZoom}
          url={asset.url}
          kind="video"
          title={title}
          onDownload={download}
        />
      )}
    </>
  );
}

export const nodeTypes: NodeTypes = {
  image_upload: ImageUploadNode,
  video_upload: VideoUploadNode,
  audio_upload: AudioUploadNode,
  image_gen: ImageGenNode,
  video_gen: VideoGenNode,
  audio_gen: AudioGenNode,
  video_concat: VideoConcatNode,
};

/** composer 参数条上的上游来源胶囊：与卡片注脚同一句话，样式随参数条。 */
function InputsPill({ inputs }: { inputs: NodeInputSource[] }) {
  const t = useCanvasT();
  const summary = summarizeInputs(inputs, t);
  if (!summary) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 rounded-md bg-muted/70 px-2 py-1 text-[11px] text-muted-foreground">
      <Link2 className="size-3" aria-hidden />
      {summary}
    </span>
  );
}
