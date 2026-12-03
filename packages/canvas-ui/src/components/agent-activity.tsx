"use client";

import type { CanvasNodeDto, CanvasState } from "@agent-test/canvas-schema";
import { MousePointer2 } from "lucide-react";
import { createContext, useEffect, useRef, useState } from "react";

/**
 * agent 动作动画：画布被 agent / MCP 操控时，把它刚做的事演出来——
 *  - **新建节点**（arrive）：一枚「agent 的鼠标」从左上角拖到右下角把节点拉开，带一圈同色的发光方框；
 *  - **更新节点**（work）：节点亮起同色方框，鼠标在卡片上随机走几处、每处点一下，像在干活；
 *  - **连线**：新连线用同色光描一遍，鼠标在连线的目标节点上干活（同上）。
 * 同时在场的几处各用一种颜色，演完鼠标和光效自己消失。
 *
 * 判断「是 agent 做的」不看增量来源，看画布当时是不是被占用（FlowCanvas 的 readOnly）：
 * 占用期间用户的结构编辑会被服务端拒绝（CANVAS_BUSY），这时发生的结构变化只能是 agent 做的。
 * 与 FitOnChange 的「agent 操控期」是同一个信号。
 */

/** 色板大小：对应 canvas.css 的 --agent-cursor-1 … --agent-cursor-6 */
const PALETTE_SIZE = 6;
/**
 * 各段动画演完后把它移出「进行中」的时刻（毫秒），鼠标与光效随之卸载。
 * 比 canvas.css 里的时长多留 100ms：入场 = --agent-fx-delay + --agent-fx-draw + --agent-fx-hold + --agent-fx-out
 * （2100ms），干活 / 连线 = --agent-fx-work + --agent-fx-hold（2300ms）。
 * 用计时器而不是 animationend：减弱动效 / 页面在后台时动画不跑，事件不会来。
 */
const ARRIVE_MS = 2200;
const WORK_MS = 2400;

/** 一个节点上正在演的动画。seq 取触发它的那一版画布 revision：同一节点再次被改时换新值，动画重头演 */
export interface AgentNodeFx {
  kind: "arrive" | "work";
  /** 色板下标（0 起） */
  color: number;
  seq: number;
}
/** 一条连线上正在演的光效 */
export interface AgentEdgeFx {
  color: number;
  seq: number;
}
export interface AgentActivity {
  nodes: ReadonlyMap<string, AgentNodeFx>;
  edges: ReadonlyMap<string, AgentEdgeFx>;
}

const IDLE: AgentActivity = { nodes: new Map(), edges: new Map() };

/** 节点卡片据此取自己身上的动画（见 canvas-nodes.tsx 的 NodeShell） */
export const AgentNodeFxContext = createContext<AgentActivity["nodes"]>(IDLE.nodes);

/** 算「内容被改了」的字段：标题、提示词、模型配置。生成状态、产物这些随生成过程自己会变，不算 */
function contentKey(n: CanvasNodeDto): string {
  return JSON.stringify([
    n.type,
    n.label,
    n.prompt,
    n.mediaChannel,
    n.mediaModel,
    n.mediaParams,
  ]);
}

/**
 * 比对前后两版画布，把 agent 这一步做的事记成动画。纯函数。
 *  - 新出现的节点 → 入场；
 *  - 内容变了的节点 → 干活；位置变了也算，但只在 revision 推进时：agent 的移动走 update_node 会推进
 *    revision，而拖动节点走 move_node、不推进（本界面占用期间不让拖，但服务端允许别的端改位置）；
 *  - 新出现的连线 → 连线光效 + 目标节点干活，两者同色。目标节点正在入场就不再叠一段，连线沿用它的颜色。
 */
export function diffAgentActivity(
  prev: CanvasState,
  next: CanvasState,
  current: AgentActivity,
): AgentActivity {
  const nodes = new Map(current.nodes);
  const edges = new Map(current.edges);
  const seq = next.revision;
  const pickColor = () => {
    const used = new Set([...nodes.values()].map((fx) => fx.color));
    let color = 0;
    while (color < PALETTE_SIZE && used.has(color)) color++;
    // 色板用完了才轮着重复
    return color < PALETTE_SIZE ? color : nodes.size % PALETTE_SIZE;
  };
  const work = (nodeId: string): number => {
    const live = nodes.get(nodeId);
    if (live?.kind === "arrive") return live.color;
    const color = live?.color ?? pickColor();
    nodes.set(nodeId, { kind: "work", color, seq });
    return color;
  };

  const before = new Map(prev.nodes.map((n) => [n.id, n]));
  const moved = next.revision !== prev.revision;
  for (const node of next.nodes) {
    const old = before.get(node.id);
    if (!old) {
      nodes.set(node.id, { kind: "arrive", color: pickColor(), seq });
    } else if (
      old !== node &&
      (contentKey(old) !== contentKey(node) ||
        (moved && (old.x !== node.x || old.y !== node.y)))
    ) {
      work(node.id);
    }
  }
  const knownEdges = new Set(prev.edges.map((e) => e.id));
  for (const edge of next.edges) {
    if (knownEdges.has(edge.id)) continue;
    edges.set(edge.id, { color: work(edge.target), seq });
  }
  return nodes.size === current.nodes.size &&
    edges.size === current.edges.size &&
    [...nodes].every(([id, fx]) => current.nodes.get(id) === fx)
    ? current
    : { nodes, edges };
}

/**
 * 跟踪 agent 正在演的动画。
 * @param canvas  画布投影（不可变更新：没动到的节点引用不变）
 * @param active  画布正被 agent / MCP 操控
 * @param loading 快照还没落地：这时节点为空是「还没加载」，落地的那一版只记基线
 */
export function useAgentActivity(
  canvas: CanvasState,
  active: boolean,
  loading: boolean,
): AgentActivity {
  // 基线：上一版画布。null = 还没记过
  const [seen, setSeen] = useState<CanvasState | null>(null);
  const [activity, setActivity] = useState<AgentActivity>(IDLE);
  // 在渲染期比对（而不是 effect 里）：新节点第一次渲染时就得带着入场样式，晚一帧会先整张闪出来
  if (!loading && seen !== canvas) {
    setSeen(canvas);
    if (seen && active) {
      setActivity((current) => diffAgentActivity(seen, canvas, current));
    }
  }

  // 每段动画一个计时器，到点把它移出；期间同一处又演了新的一段（seq 变了）就不动它
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const pending = timers.current;
    const expire = (
      token: string,
      ms: number,
      drop: (current: AgentActivity) => AgentActivity,
    ) => {
      if (pending.has(token)) return;
      pending.set(
        token,
        setTimeout(() => {
          pending.delete(token);
          setActivity(drop);
        }, ms),
      );
    };
    for (const [id, fx] of activity.nodes) {
      expire(`n:${id}:${fx.seq}`, fx.kind === "arrive" ? ARRIVE_MS : WORK_MS, (current) => {
        if (current.nodes.get(id) !== fx) return current;
        const nodes = new Map(current.nodes);
        nodes.delete(id);
        return { ...current, nodes };
      });
    }
    for (const [id, fx] of activity.edges) {
      expire(`e:${id}:${fx.seq}`, WORK_MS, (current) => {
        if (current.edges.get(id) !== fx) return current;
        const edges = new Map(current.edges);
        edges.delete(id);
        return { ...current, edges };
      });
    }
  }, [activity]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
    };
  }, []);

  return activity;
}

/** 内联注入 CSS 自定义属性；CSSProperties 不含自定义属性键，故就近断言（安全：只放颜色变量与百分比坐标） */
function fxVars(vars: Record<`--${string}`, string>): React.CSSProperties {
  return vars as React.CSSProperties;
}

const colorVar = (color: number) => `var(--agent-cursor-${color + 1})`;
/** 伴色：全屏光环上紧挨着主色的那一色（见 canvas.css 的 --agent-cursor-N-b），描边 / 光晕用主色→伴色过渡 */
const partnerVar = (color: number) => `var(--agent-cursor-${color + 1}-b)`;

/**
 * 入场：鼠标 + 被拉开的发光方框。挂在节点卡片旁边（同一个 react-flow 节点容器里），铺满卡片的范围；
 * 卡片自己的揭开（.canvas-node--arriving）与这里的拖拽共用一组时长，所以两者同时挂上就天然同步。
 */
export function AgentArrivalFx({ color }: { color: number }) {
  return (
    <div
      className="canvas-agent-fx"
      data-testid="agent-arrival"
      data-color={color}
      aria-hidden
      style={fxVars({
        "--agent-fx-color": colorVar(color),
        "--agent-fx-color-b": partnerVar(color),
      })}
    >
      <div className="canvas-agent-fx__frame" />
      <MousePointer2 className="canvas-agent-fx__cursor" />
    </div>
  );
}

/** 字符串 → 32 位种子（FNV-1a） */
function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return h >>> 0;
}

/** 带种子的伪随机数（mulberry32）：同一个种子给同一串数，渲染期用它才是纯的 */
function seededRandom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 鼠标在卡片上依次停的四个点（卡片宽高的百分比）。四个象限各取一点、顺序打乱：
 * 每一步都跨过半张卡片，看得出是在挪动，而不是原地抖。
 */
export function workWaypoints(seed: string): { x: number; y: number }[] {
  const random = seededRandom(hashSeed(seed));
  const quadrants = [0, 1, 2, 3];
  for (let i = quadrants.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [quadrants[i], quadrants[j]] = [quadrants[j], quadrants[i]];
  }
  return quadrants.map((q) => ({
    x: Math.round((q % 2 === 0 ? 12 : 55) + random() * 33),
    y: Math.round((q < 2 ? 16 : 56) + random() * 28),
  }));
}

/** 干活：整张卡片亮起发光方框，鼠标随机走四处、后三处各点一下 */
export function AgentWorkFx({
  nodeId,
  seq,
  color,
}: {
  nodeId: string;
  seq: number;
  color: number;
}) {
  const [p0, p1, p2, p3] = workWaypoints(`${nodeId}:${seq}`);
  return (
    <div
      className="canvas-agent-fx canvas-agent-fx--work"
      data-testid="agent-working"
      data-color={color}
      aria-hidden
      style={fxVars({
        "--agent-fx-color": colorVar(color),
        "--agent-fx-color-b": partnerVar(color),
        "--p0x": `${p0.x}%`,
        "--p0y": `${p0.y}%`,
        "--p1x": `${p1.x}%`,
        "--p1y": `${p1.y}%`,
        "--p2x": `${p2.x}%`,
        "--p2y": `${p2.y}%`,
        "--p3x": `${p3.x}%`,
        "--p3y": `${p3.y}%`,
      })}
    >
      <div className="canvas-agent-fx__frame" />
      <span className="canvas-agent-fx__tap" />
      <MousePointer2 className="canvas-agent-fx__cursor" />
    </div>
  );
}

/** 连线光效用的颜色变量（连线组件在 SVG 里，自己画那条发光的线，见 canvas-edges.tsx） */
export function agentEdgeStyle(fx: AgentEdgeFx): React.CSSProperties {
  return fxVars({
    "--agent-fx-color": colorVar(fx.color),
    "--agent-fx-color-b": partnerVar(fx.color),
  });
}
