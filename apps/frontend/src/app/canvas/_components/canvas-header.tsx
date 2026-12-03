"use client";

import { type CanvasRunLock, isMcpLock } from "@agent-test/canvas-schema";
import {
  CanvasIsland,
  CanvasIslandButton,
  CanvasIslandDivider,
  CanvasSaveStatus,
  type SaveState,
} from "@agent-test/canvas-ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  FlaskConical,
  Lock,
  Monitor,
  Moon,
  Pause,
  Play,
  Sun,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useRouter } from "next/navigation";
import { useRef, useState, useSyncExternalStore } from "react";

import { AgentLogo, agentDisplayName } from "@/components/mcp-server/agent-logo";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { renameCanvas } from "@/lib/api";
import { cn } from "@/lib/utils";


/**
 * 桌面端悬浮面板顶部要让出的高度：上边距 12 + 岛高 46 + 与面板的间距 12。
 * 岛高 46 = 按钮 36（size-9）+ 容器 padding 8（p-1 上下）+ 边框 2。
 * ⚠️ 改岛的 `top-3`、按钮尺寸或 CanvasIsland 的 padding 时必须同步改这里，
 * 否则面板会压到岛上（或与岛之间空出多余的缝）。
 */
export const CANVAS_HEADER_INSET = 70;

const emptySubscribe = () => () => {};

/**
 * 亮/暗切换（画布版）。逻辑与 `app/_components/theme-toggle` 同源，但那个是 shadcn
 * Button 的 icon-sm 尺寸，塞进浮岛会比其它悬浮键矮一圈；这里只借它的 mounted 守卫写法，
 * 外观走 CanvasIslandButton 以对齐画布上的其它按钮。
 *
 * mounted 守卫用 useSyncExternalStore：SSR 与首个客户端渲染都返回 false，渲染与服务端
 * 一致的占位图标，避免读不到 resolvedTheme 造成水合不一致（也规避 set-state-in-effect）。
 */
function CanvasThemeButton() {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const isDark = mounted && resolvedTheme === "dark";

  return (
    <CanvasIslandButton
      icon={isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
      label={isDark ? "切换到浅色" : "切换到暗色"}
      tooltipSide="left"
      onClick={() => setTheme(isDark ? "light" : "dark")}
    />
  );
}

/** 画布标题：点一下就地改名。提交后乐观显示新名，等快照回来再交还给服务端值。 */
function CanvasTitle({
  sessionId,
  title,
}: {
  sessionId: string;
  title: string | null;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 提交后到快照刷新回来之前，先显示用户刚输入的名字，避免闪回旧值
  const [pending, setPending] = useState<string | null>(null);
  // Esc/Enter 与随后的 blur 会连着触发两次，用它保证只结算一次
  const finishRef = useRef(false);

  const shown = pending ?? title ?? "Untitled canvas";
  // 服务端值追上来了就交还控制权（render 期同步 state，规避 Next16 的 effect-setState 限制）
  if (pending !== null && title === pending) setPending(null);

  const rename = useMutation({
    mutationFn: (next: string) => renameCanvas(sessionId, next),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["canvas", sessionId] });
      void qc.invalidateQueries({ queryKey: ["canvas-list"] });
    },
  });

  function start() {
    finishRef.current = false;
    setDraft(title ?? "");
    setEditing(true);
  }
  function commit() {
    if (finishRef.current) return;
    finishRef.current = true;
    const next = draft.trim();
    setEditing(false);
    if (next && next !== title) {
      setPending(next);
      rename.mutate(next);
    }
  }
  function cancel() {
    if (finishRef.current) return;
    finishRef.current = true;
    setEditing(false);
  }

  if (editing) {
    return (
      <Input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          else if (e.key === "Escape") cancel();
        }}
        aria-label="Canvas name"
        className="h-7 w-44 px-2 py-0 text-sm max-md:w-28"
      />
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={start}
            title={shown}
            className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-sm font-medium text-foreground transition-colors hover:bg-accent motion-reduce:transition-none"
          />
        }
      >
        {shown}
      </TooltipTrigger>
      <TooltipContent side="bottom">Click to rename</TooltipContent>
    </Tooltip>
  );
}

/**
 * 测试模式（Mock）开关：紧挨画布名，因为它是「这块画布怎么跑」的设置。
 * 开启时整枚换成警示色淡底 + 描边——一眼看得出这块画布的生成是模拟的；文字仍用正文色，
 * 警示色只染图标（琥珀色当文字在浅底上对比度不够）。
 */
function MockToggle({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-pressed={on}
            aria-label={on ? "Mock mode on" : "Mock mode off"}
            onClick={() => onChange(!on)}
            className={cn(
              "flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 max-md:h-9",
              "focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none",
              on
                ? "border-warning/60 bg-warning/15 text-foreground hover:bg-warning/25"
                : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          />
        }
      >
        <FlaskConical
          className={cn("size-3.5", on && "text-warning")}
          aria-hidden
        />
        Mock
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {on
          ? "Generations on this canvas are simulated — no cost"
          : "Turn on to simulate generations without cost"}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * 一键暂停 / 继续：画布上有生成在跑才出现「Pause all」，有暂停中的才出现「Resume all」。
 * 与 Mock 开关同一套胶囊形态，挨着画布名——都是「这块画布的生成怎么跑」的控制。
 * agent 运行中也可用：生成多半就是 agent 触发的，这时最需要能叫停。
 */
function GenerationControl({
  running,
  paused,
  onPause,
  onResume,
}: {
  running: number;
  paused: number;
  onPause: () => void;
  onResume: () => void;
}) {
  const pill =
    "flex h-7 shrink-0 items-center gap-1 rounded-full border border-border px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none max-md:h-9";
  return (
    <>
      {running > 0 && (
        <Tooltip>
          <TooltipTrigger
            render={<button type="button" onClick={onPause} className={pill} />}
          >
            <Pause className="size-3.5" aria-hidden />
            Pause all
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {`Hold ${running} generation${running === 1 ? "" : "s"} not yet sent to the model`}
          </TooltipContent>
        </Tooltip>
      )}
      {paused > 0 && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button type="button" onClick={onResume} className={pill} />
            }
          >
            <Play className="size-3.5" aria-hidden />
            Resume all
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {`Resume ${paused} paused generation${paused === 1 ? "" : "s"}`}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

/** 状态胶囊里的「自动聚焦」开关：agent 操控期间视野要不要跟着它刚建的节点、刚接的线走 */
interface FollowAgentProps {
  followAgent: boolean;
  onFollowAgentChange: (next: boolean) => void;
}

function FollowAgentSwitch({ followAgent, onFollowAgentChange }: FollowAgentProps) {
  return (
    <>
      <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden />
      <Tooltip>
        <TooltipTrigger
          render={
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-muted-foreground" />
          }
        >
          <span className="max-md:hidden">Auto-focus</span>
          <Switch
            size="sm"
            aria-label="Auto-focus on agent changes"
            checked={followAgent}
            onCheckedChange={onFollowAgentChange}
          />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {followAgent
            ? "The view follows what the agent adds and connects"
            : "The view stays where you left it while the agent works"}
        </TooltipContent>
      </Tooltip>
    </>
  );
}

/** agent 运行中的状态胶囊：一颗脉动点 + 一句话 + 只读锁 + 自动聚焦开关，不用转圈。 */
function AgentRunningBadge(follow: FollowAgentProps) {
  return (
    <div className="canvas-badge-pop pointer-events-auto flex h-8 items-center gap-2 rounded-full border border-border bg-card/85 pl-2.5 pr-3 text-xs shadow-lg backdrop-blur-md">
      {/* 与侧栏画布列表的运行态圆点同一套语言（见 canvas-sidebar 的 STATUS_DOT） */}
      <span
        className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary"
        aria-hidden
      />
      <span className="font-medium text-foreground" role="status">
        {/* 小屏换更短的说法，横向放得下左右两座岛 */}
        <span className="max-md:hidden">Agent working</span>
        <span className="md:hidden">Running</span>
      </span>
      <Tooltip>
        <TooltipTrigger
          render={<span tabIndex={0} className="flex shrink-0 items-center" />}
        >
          <Lock className="size-3 text-muted-foreground" strokeWidth={2.5} />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          Canvas is read-only while the agent runs
        </TooltipContent>
      </Tooltip>
      <FollowAgentSwitch {...follow} />
    </div>
  );
}

/**
 * 别的 agent 持有运行锁时的状态胶囊：与 AgentRunningBadge 同一套形态，换成对应图标与说法。
 * 持锁方有两种：desktop 本机 agent，与经画布 MCP 对外服务操作的第三方 agent（holderId 带 mcp: 前缀）。
 * 锁的说明（desktop 对话标题 / 第三方客户端名）放进 tooltip，胶囊本身保持短句。
 */
function DesktopLockBadge({
  lock,
  ...follow
}: { lock: CanvasRunLock } & FollowAgentProps) {
  const external = isMcpLock(lock);
  // 外部 agent 的 label 是它自报的名字（Claude Code / Codex / Cursor…），见 AgentLogo
  const agent = external && lock.label ? agentDisplayName(lock.label) : null;
  return (
    <div className="canvas-badge-pop pointer-events-auto flex h-8 max-w-[min(28rem,calc(100vw-2rem))] items-center gap-2 rounded-full border border-border bg-card/85 pl-2.5 pr-3 text-xs shadow-lg backdrop-blur-md">
      {external ? (
        <AgentLogo
          agent={lock.label}
          className="size-3.5 text-muted-foreground"
        />
      ) : (
        <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 truncate font-medium text-foreground" role="status">
        {external ? (
          <>
            {agent ?? "External agent"}
            <span className="max-md:hidden"> is editing</span>
          </>
        ) : (
          <>
            <span className="max-md:hidden">Desktop agent is editing</span>
            <span className="md:hidden">Desktop editing</span>
          </>
        )}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={<span tabIndex={0} className="flex shrink-0 items-center" />}
        >
          <Lock className="size-3 text-muted-foreground" strokeWidth={2.5} />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {external
            ? `Read-only while ${agent ?? "an external agent"} edits this canvas over MCP`
            : lock.label
              ? `Read-only while the desktop agent works on “${lock.label}”`
              : "Canvas is read-only while the desktop agent runs"}
        </TooltipContent>
      </Tooltip>
      <FollowAgentSwitch {...follow} />
    </div>
  );
}

/**
 * 画布顶部的悬浮控件：左边「返回 + 画布名」，紧挨着是保存状态，中间是运行状态，右边主题切换。
 *
 * 刻意不做成横跨画布的一条 header——那会把画布从视觉上切开，也和底部缩放条、右侧面板入口
 * 那种「内容撑开的小岛」不是一套语言。保存状态与运行状态都不是常驻信息，各自是会自己来去的
 * 独立胶囊，不占据常驻岛里的位置。
 *
 * 手机上同样展示，只是标题更窄、运行状态换短文案、保存状态收成纯图标。
 * 桌面面板的可摆放区域由 `CANVAS_HEADER_INSET` 从顶部让开。
 */
export function CanvasHeader({
  sessionId,
  title,
  saveStates,
  busy,
  desktopLock,
  followAgent,
  onFollowAgentChange,
  mockMedia,
  mockMediaAvailable,
  onMockMediaChange,
  runningCount,
  pausedCount,
  onPauseAll,
  onResumeAll,
}: {
  sessionId: string;
  /** 画布标题；快照未落地时为 null，先占位免得岛塌成一个光秃秃的圆 */
  title: string | null;
  saveStates: Record<string, SaveState>;
  /** agent 运行中：中间浮出运行状态胶囊 */
  busy: boolean;
  /** desktop 本机 agent 正持有运行锁（已过期的不算）：中间浮出「Desktop agent is editing」 */
  desktopLock: CanvasRunLock | null;
  /** 状态胶囊里的「自动聚焦」开关：agent 操控期间视野是否跟着它的改动走 */
  followAgent: boolean;
  onFollowAgentChange: (next: boolean) => void;
  /** 测试模式（Mock）开关 */
  mockMedia: boolean;
  /** 当前环境允许测试模式才显示开关 */
  mockMediaAvailable: boolean;
  onMockMediaChange: (next: boolean) => void;
  /** 排队 / 生成中的节点数：>0 时出「Pause all」 */
  runningCount: number;
  /** 暂停中的节点数：>0 时出「Resume all」 */
  pausedCount: number;
  onPauseAll: () => void;
  onResumeAll: () => void;
}) {
  const router = useRouter();

  return (
    // 透明的布局条，只负责排布——视觉上仍是彼此分离的几座岛，画布并没有被一条 header 切开。
    // 用 flex 而不是各自绝对定位：左右两组 flex-1 等分剩余空间，中间那枚就落在正中，
    // 且 flex 天然不重叠——绝对居中的写法感知不到两侧宽度，小屏上会和左岛压在一起。
    <div className="pointer-events-none absolute inset-x-3 top-3 z-20 flex items-center gap-2">
      {/* 左：常驻的岛 + 会自己来去的保存状态，后者跟在岛右边而不是塞进去。
          min-w-0 让空间不够时标题先截断，而不是把中间那枚挤走 */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <CanvasIsland className="min-w-0 pr-2">
          <CanvasIslandButton
            icon={<ArrowLeft className="size-4" />}
            label="Back to canvases"
            onClick={() => router.push("/canvas-list")}
          />
          <CanvasIslandDivider />
          <CanvasTitle sessionId={sessionId} title={title} />
          {/* 环境禁用时开关不出现；但画布若仍开着（环境刚被关），照样显示好让人关掉——否则生成会一直被拒 */}
          {(mockMediaAvailable || mockMedia) && (
            <MockToggle on={mockMedia} onChange={onMockMediaChange} />
          )}
          <GenerationControl
            running={runningCount}
            paused={pausedCount}
            onPause={onPauseAll}
            onResume={onResumeAll}
          />
        </CanvasIsland>
        <CanvasSaveStatus
          saveStates={saveStates}
          className="canvas-badge-pop h-8 shrink-0 rounded-full border border-border bg-card/85 px-2.5 shadow-lg backdrop-blur-md"
        />
      </div>

      <div className="shrink-0">
        {busy ? (
          <AgentRunningBadge
            followAgent={followAgent}
            onFollowAgentChange={onFollowAgentChange}
          />
        ) : (
          desktopLock && (
            <DesktopLockBadge
              lock={desktopLock}
              followAgent={followAgent}
              onFollowAgentChange={onFollowAgentChange}
            />
          )
        )}
      </div>

      <div className="flex min-w-0 flex-1 justify-end">
        <CanvasIsland>
          <CanvasThemeButton />
        </CanvasIsland>
      </div>
    </div>
  );
}
