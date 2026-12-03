import { useEffect, useRef, useState, type RefObject } from "react";

import {
  APPEAR_FROM,
  CYAN,
  CYAN_X,
  CYAN_Y,
  DEFORM_UNTIL,
  GAIN,
  GLOW_PX_SCALE,
  HAZE,
  PINK,
  PRESS,
  PRESS_DEG,
  PUSH,
  PUSH_MAX,
  SPREAD,
  SPREAD_UNTIL,
  STEADY_FROM,
  THICKNESS,
  VANISH_SECONDS,
  VANISH_TOTAL,
  anchorAngles,
  glowField,
  kf,
  randomVariant,
  smoothstep,
  steadyTime,
  type GlowSide,
  type GlowVariant,
} from "../lib/agent-glow-timeline";

/** 光从哪一侧触发：宿主按 agent 对话所在的那一侧传（对话在左就从左边涌入） */
export type AgentGlowOrigin = "left" | "right";

type Phase =
  | { kind: "appear"; start: number }
  | { kind: "steady"; start: number }
  | {
      kind: "vanish";
      start: number;
      /** 开始消失那一刻的状态：从这里往回收，中途打断出现也不会跳 */
      time: number;
      sides: Record<GlowSide, number>;
      gain: number;
    };

/** 三层光环各自的带宽倍数：乳白内晕（最宽最虚）/ 彩色主光 / 贴边的高饱和细芯 */
const BAND_MUL = { milk: 1.4, glow: 0.72, core: 0.28 } as const;

/**
 * agent 操控画布时的边缘光效（iOS 风格）：光从触发侧涌入、整屏铺色，收拢成沿四边的彩色光环，
 * 颜色沿一圈连续流动、偶有呼吸；结束时四边先后退回边缘。时间轴与配色见 agent-glow-timeline.ts。
 *
 * 逐帧更新直接写 DOM 样式（rAF），不经 React 渲染：每帧重渲染会把整块画布拖进 reconcile。
 * 只在「出现 / 消失」切换时更新一次 React 状态，用来挂载 / 卸载这几层元素。
 */
export function AgentGlow({
  active,
  origin,
  contentRef,
}: {
  active: boolean;
  origin: AgentGlowOrigin;
  /**
   * 光效底下的页面（画布内容）：光涌入时把它推离触发侧、触发侧往里压，约 0.6s 后回弹复原。
   * 只写 transform（合成层动画，不触发布局）；不传就不变形。
   */
  contentRef?: RefObject<HTMLElement | null>;
}) {
  // 消失动画要比 active 多留 0.22s：用渲染期派生状态记「正在退场」（React 认可的写法，不在 effect 里同步 setState）
  const [prevActive, setPrevActive] = useState(active);
  const [leaving, setLeaving] = useState(false);
  if (active !== prevActive) {
    setPrevActive(active);
    setLeaving(!active);
  }
  const visible = active || leaving;

  const activeRef = useRef(active);
  const originRef = useRef(origin);
  useEffect(() => {
    activeRef.current = active;
    originRef.current = origin;
  }, [active, origin]);

  const rootRef = useRef<HTMLDivElement>(null);
  const hazeRef = useRef<HTMLDivElement>(null);
  const washRef = useRef<HTMLDivElement>(null);
  const tintRef = useRef<HTMLDivElement>(null);
  const milkWrapRef = useRef<HTMLDivElement>(null);
  const milkRef = useRef<HTMLDivElement>(null);
  const glowWrapRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const coreWrapRef = useRef<HTMLDivElement>(null);
  const coreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!visible) return;
    const root = rootRef.current;
    const haze = hazeRef.current;
    const wash = washRef.current;
    const tint = tintRef.current;
    const milkWrap = milkWrapRef.current;
    const milk = milkRef.current;
    const glowWrap = glowWrapRef.current;
    const glow = glowRef.current;
    const coreWrap = coreWrapRef.current;
    const core = coreRef.current;
    if (!root || !haze || !wash || !tint || !milkWrap || !milk || !glowWrap || !glow || !coreWrap || !core) {
      return;
    }

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // 尺寸只在变化时读（ResizeObserver），逐帧只写不读，免得每帧强制回流
    let size = { w: root.clientWidth, h: root.clientHeight };
    let angles = anchorAngles(size.w || 1, size.h || 1);
    let radius = parseFloat(getComputedStyle(root).borderTopLeftRadius) || 0;
    const ro = new ResizeObserver(() => {
      size = { w: root.clientWidth, h: root.clientHeight };
      angles = anchorAngles(size.w || 1, size.h || 1);
      radius = parseFloat(getComputedStyle(root).borderTopLeftRadius) || 0;
    });
    ro.observe(root);

    const now = () => performance.now() / 1000;
    // 减弱动态效果：跳过涌入与退场，只给一圈静止的光环
    let phase: Phase = reduced ? { kind: "steady", start: now() } : { kind: "appear", start: now() };
    let frame = 0;
    let raf = 0;
    let lastSides: Record<GlowSide, number> = { top: 0, right: 0, bottom: 0, left: 0 };
    let lastGain = 0;
    let lastTime = APPEAR_FROM;
    // 每次触发随机一组开场配色（起始颜色、哪种颜色先落在触发侧、涌入铺色的搭配），不再每次都是同一个颜色先出现
    let variant: GlowVariant = randomVariant();

    /** 一层光环带：四边厚度独立；内缘在圆角处是「容器圆角 + 0.9×带宽」的大圆弧——
     *  元素向外扩 E、加大自身圆角，外缘落在容器外被裁掉，只留柔和的内弧 */
    const setBand = (el: HTMLElement, sides: Record<GlowSide, number>, mul: number) => {
      const p = { top: sides.top * mul, right: sides.right * mul, bottom: sides.bottom * mul, left: sides.left * mul };
      const avg = (p.top + p.right + p.bottom + p.left) / 4;
      const rin = radius + 0.9 * avg;
      const e = 0.6 * (rin + avg) + 4;
      el.style.inset = `${-e}px`;
      el.style.padding = `${(p.top + e).toFixed(2)}px ${(p.right + e).toFixed(2)}px ${(p.bottom + e).toFixed(2)}px ${(p.left + e).toFixed(2)}px`;
      el.style.borderRadius = `${(rin + avg + e).toFixed(2)}px`;
    };

    const render = (t: number, sides: Record<GlowSide, number>, gain: number) => {
      setBand(glow, sides, BAND_MUL.glow);
      setBand(milk, sides, BAND_MUL.milk);
      setBand(core, sides, BAND_MUL.core);
      const ring = (sides.top + sides.right + sides.bottom + sides.left) / 4;
      milkWrap.style.filter = `blur(${(ring * 1.0 + 2).toFixed(2)}px)`;
      milkWrap.style.opacity = (gain * 0.8).toFixed(3);
      glowWrap.style.filter = `blur(${(ring * 0.5 + 1).toFixed(2)}px)`;
      glowWrap.style.opacity = (gain * 0.9).toFixed(3);
      coreWrap.style.filter = `blur(${(ring * 0.12 + 0.5).toFixed(2)}px) saturate(1.25)`;
      coreWrap.style.opacity = (gain * 0.75).toFixed(3);
      glow.style.background = glowField(t, 72, angles, variant);
      core.style.background = glowField(t, 63, angles, variant);

      // 光从触发侧（未镜像时是右侧 35% 高处）向整圈扩散
      const sp = kf(SPREAD, t);
      const mask =
        t > SPREAD_UNTIL ? "none" : `radial-gradient(${sp}% ${(sp * 0.55).toFixed(1)}% at 100% 35%, #000 55%, transparent 100%)`;
      for (const w of [milkWrap, glowWrap, coreWrap]) w.style.maskImage = mask;

      // 涌入时的整屏铺色：一团光从触发侧上方铺进来、另一团横扫（两色每次随机挑一组，录屏原版是粉 + 青）；
      // tint 层用滤色把深色内容染上颜色
      haze.style.opacity = kf(HAZE, t).toFixed(3);
      const pink = kf(PINK, t);
      const cyan = kf(CYAN, t);
      // 录屏是竖屏手机：铺色的尺寸与横扫距离都按「一个手机屏宽」pw 换算，只铺在触发侧那一块；
      // 直接用百分比的话，放到横向的大画布上会变成一条横贯全屏的宽带
      const pw = Math.min(size.w, size.h * 0.74);
      const cx = size.w - pw + (kf(CYAN_X, t) / 100) * pw;
      const washBg = (a: number) =>
        pink + cyan < 0.001
          ? "none"
          : `radial-gradient(${(1.15 * pw).toFixed(0)}px ${(0.27 * size.h).toFixed(0)}px at ${cx.toFixed(0)}px ${kf(CYAN_Y, t).toFixed(1)}%, hsl(${variant.wash[0]} 100% 66% / ${(cyan * a).toFixed(3)}), transparent 75%),` +
            `radial-gradient(${(1.2 * pw).toFixed(0)}px ${(0.48 * size.h).toFixed(0)}px at 100% 8%, hsl(${variant.wash[1]} 100% 72% / ${(pink * a).toFixed(3)}), transparent 72%)`;
      wash.style.background = washBg(0.7);
      tint.style.background = washBg(1);
    };

    const sidesAt = (t: number): Record<GlowSide, number> => ({
      top: kf(THICKNESS.top, t) * GLOW_PX_SCALE,
      right: kf(THICKNESS.right, t) * GLOW_PX_SCALE,
      bottom: kf(THICKNESS.bottom, t) * GLOW_PX_SCALE,
      left: kf(THICKNESS.left, t) * GLOW_PX_SCALE,
    });

    /** 底下页面的变形：录屏里光从右侧来，界面被往左推、右侧往里压；左侧触发时方向全部镜像 */
    const content = contentRef?.current ?? null;
    let deformed = false;
    const deform = (t: number) => {
      if (!content) return;
      const push = t < DEFORM_UNTIL ? kf(PUSH, t) : 0;
      const press = t < DEFORM_UNTIL ? kf(PRESS, t) : 0;
      if (push === 0 && press === 0) {
        if (deformed) {
          content.style.transform = "";
          content.style.transformOrigin = "";
          deformed = false;
        }
        return;
      }
      // dir = 1：光从右侧来，往左推；-1：从左侧来，往右推
      const dir = originRef.current === "right" ? 1 : -1;
      const dx = -dir * push * PUSH_MAX * size.w;
      // 以远离触发侧的那条边为轴，触发侧绕它往屏幕里转一点 → 近处被压小，像被按进去
      const deg = dir * Math.max(press, push * 0.8) * PRESS_DEG;
      content.style.transformOrigin = dir === 1 ? "0% 35%" : "100% 35%";
      content.style.transform = `perspective(${Math.max(800, size.w * 1.6).toFixed(0)}px) translateX(${dx.toFixed(2)}px) rotateY(${deg.toFixed(3)}deg)`;
      deformed = true;
    };
    const resetDeform = () => {
      if (content && deformed) {
        content.style.transform = "";
        content.style.transformOrigin = "";
        deformed = false;
      }
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      frame++;
      const n = now();

      if (!activeRef.current && phase.kind !== "vanish") {
        phase = { kind: "vanish", start: n, time: lastTime, sides: lastSides, gain: lastGain };
      } else if (activeRef.current && phase.kind === "vanish") {
        phase = reduced ? { kind: "steady", start: n } : { kind: "appear", start: n };
        variant = randomVariant();
      }

      if (phase.kind === "vanish") {
        const e = n - phase.start;
        resetDeform();
        if (reduced || e >= VANISH_TOTAL) {
          cancelAnimationFrame(raf);
          setLeaving(false);
          return;
        }
        const from = phase.sides;
        const shrink = (s: GlowSide) => from[s] * (1 - smoothstep(e / VANISH_SECONDS[s]));
        render(
          phase.time,
          { top: shrink("top"), right: shrink("right"), bottom: shrink("bottom"), left: shrink("left") },
          phase.gain * (1 - e / VANISH_TOTAL),
        );
        return;
      }

      let t: number;
      if (phase.kind === "appear") {
        t = APPEAR_FROM + (n - phase.start);
        if (t >= STEADY_FROM) {
          phase = { kind: "steady", start: n };
          t = STEADY_FROM;
        }
      } else {
        if (reduced) {
          // 减弱动态效果：只画第一帧，之后停住不动（不能再走下面的隔帧判断——第一帧是奇数帧，会被它拦掉，光环一次都画不出来）
          if (frame > 1) return;
        } else if (frame % 2 === 1) {
          // 停留阶段变化很慢：隔帧更新就够，省一半重绘
          return;
        }
        t = steadyTime(n - phase.start);
      }
      const sides = sidesAt(t);
      const gain = kf(GAIN, t);
      lastSides = sides;
      lastGain = gain;
      lastTime = t;
      render(t, sides, gain);
      if (!reduced) deform(t);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      resetDeform();
    };
  }, [visible, contentRef]);

  if (!visible) return null;
  return (
    <div
      ref={rootRef}
      className="canvas-agent-glow"
      data-testid="agent-glow"
      data-origin={origin}
      data-state={active ? "active" : "leaving"}
      aria-hidden
      // 录屏里光从右侧触发；左侧触发 = 整体水平镜像（扩散起点、横扫方向、消失先后都跟着翻过来）
      style={origin === "left" ? { transform: "scaleX(-1)" } : undefined}
    >
      <div ref={hazeRef} className="canvas-agent-glow__haze" />
      <div ref={washRef} className="canvas-agent-glow__wash" />
      <div ref={tintRef} className="canvas-agent-glow__wash canvas-agent-glow__tint" />
      <div ref={milkWrapRef} className="canvas-agent-glow__wrap">
        <div ref={milkRef} className="canvas-agent-glow__ring canvas-agent-glow__ring--milk" />
      </div>
      <div ref={glowWrapRef} className="canvas-agent-glow__wrap">
        <div ref={glowRef} className="canvas-agent-glow__ring" />
      </div>
      <div ref={coreWrapRef} className="canvas-agent-glow__wrap">
        <div ref={coreRef} className="canvas-agent-glow__ring" />
      </div>
    </div>
  );
}
