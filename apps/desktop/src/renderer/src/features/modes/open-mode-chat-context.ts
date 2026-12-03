/**
 * 「用某个模式开一个新会话」的入口函数（由外壳 App 提供）：设置页的「用 AI 创建 / 让 AI 修改」、
 * 对话里保存模式后的卡片拿它新建会话并切过去，不用把导航回调一层层传下去。
 * 没有提供方时为 null，入口按钮不显示。
 */
import { createContext, useContext } from 'react';

export interface ModeChatTarget {
  /** 新会话用的模式（自建模式 id，或创造模式的保留 id） */
  modeId: string;
  /** 预填进输入框的文字（不自动发送） */
  draft?: string;
}

export const ModeChatOpenerContext = createContext<((target: ModeChatTarget) => void) | null>(null);

export function useOpenModeChat(): ((target: ModeChatTarget) => void) | null {
  return useContext(ModeChatOpenerContext);
}
