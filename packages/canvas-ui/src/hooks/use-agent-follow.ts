"use client";

import { useSyncExternalStore } from "react";

/**
 * 「agent 操控画布时视野要不要跟着它走」的开关（FlowCanvas 的 followAgent）。
 * 记在本机（localStorage），web 与 desktop 共用这一个键；默认开。
 * 开关画在宿主的「Agent working」状态条里，画布编辑区只读这个值——两处用同一个 hook 就对得上。
 */
const STORAGE_KEY = "canvas.agent.follow";

const listeners = new Set<() => void>();
/** 本机存储不可用（隐私模式等）时的兜底：至少这一次打开期间开关是好用的 */
let fallback: boolean | null = null;

function read(): boolean {
  if (fallback !== null) return fallback;
  try {
    return localStorage.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function write(next: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(next));
    fallback = null;
  } catch {
    fallback = next;
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  // 别的窗口 / 标签页改了也跟上
  window.addEventListener("storage", notify);
  return () => {
    listeners.delete(notify);
    window.removeEventListener("storage", notify);
  };
}

/** [是否跟随, 设置]。SSR 与首个客户端渲染都按默认值（开），水合后读回本机的选择 */
export function useAgentFollow(): [boolean, (next: boolean) => void] {
  const follow = useSyncExternalStore(subscribe, read, () => true);
  return [follow, write];
}
