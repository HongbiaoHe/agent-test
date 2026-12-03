/**
 * 创建类工具（剪辑工程、画布）成功后「倒计时自动打开」的状态（纯逻辑，单测见 auto-open.test.ts）：
 * 实时到达的 tool_end 登记一个到期时间，对应的卡片据此显示倒计时、到点打开，用户可以取消。
 * 只登记实时事件——重开会话、回放历史时卡片照常出现，但不会自动打开。
 */
import { CANVAS_CARD_TOOLS, parseCanvasResult } from '@/features/canvas/lib/tool-result';
import { parseVideoProjectResult, VIDEO_PROJECT_TOOL } from '@/features/video-editor/lib/tool-result';

/** 工具成功后等多久自动打开 */
export const AUTO_OPEN_DELAY_MS = 5000;

export const videoAutoOpenKey = (path: string) => `video:${path}`;
export const canvasAutoOpenKey = (canvasId: string) => `canvas:${canvasId}`;

/** 这个工具结果对应哪张卡片要自动打开；不是创建类工具、或工具失败（解析不出卡片）时为 null */
export function autoOpenKeyOf(toolName: unknown, content: unknown): string | null {
  if (toolName === VIDEO_PROJECT_TOOL) {
    const info = parseVideoProjectResult(content);
    return info ? videoAutoOpenKey(info.path) : null;
  }
  if (typeof toolName === 'string' && CANVAS_CARD_TOOLS.includes(toolName)) {
    const info = parseCanvasResult(content);
    return info ? canvasAutoOpenKey(info.canvasId) : null;
  }
  return null;
}

export interface AutoOpenStore {
  /** 这张卡片自动打开的到期时间（ms）；没有待打开的为 null */
  deadline: (key: string) => number | null;
  /** 登记一次自动打开（同一张卡片再次登记 = 重新计时） */
  schedule: (key: string, deadline: number) => void;
  /** 取消 / 已经打开 */
  clear: (key: string) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createAutoOpenStore(): AutoOpenStore {
  const pending = new Map<string, number>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of listeners) l();
  };
  return {
    deadline: (key) => pending.get(key) ?? null,
    schedule: (key, deadline) => {
      pending.set(key, deadline);
      notify();
    },
    clear: (key) => {
      if (pending.delete(key)) notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** 卡片上显示的剩余秒数：向上取整，最后一秒内显示 1（不显示 0） */
export function secondsLeft(deadline: number, now: number): number {
  return Math.max(1, Math.ceil((deadline - now) / 1000));
}
