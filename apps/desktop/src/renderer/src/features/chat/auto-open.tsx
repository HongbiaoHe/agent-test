/**
 * 创建类工具（剪辑工程、画布）成功后的「倒计时自动打开」：
 * - AutoOpenProvider：订阅本会话**实时**到达的 tool_end，成功的创建类工具登记一个 5 秒后的自动打开（回放历史不登记）；
 * - useAutoOpen：卡片拿它读剩余秒数，到点调用自己的打开动作；用户可以取消，或直接点卡片上的打开按钮（都会清掉倒计时）；
 * - AutoOpenNotice：卡片底部那一行「N 秒后自动打开 · 取消」。
 * 倒计时由卡片驱动：卡片没渲染出来（如折叠着的子 agent 线程里）就不会在用户看不到取消入口的情况下自己打开。
 */
import { createContext, type ReactNode, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { agent } from '@/lib/agent-client';
import { useNow } from './hooks/use-now';
import { AUTO_OPEN_DELAY_MS, type AutoOpenStore, autoOpenKeyOf, createAutoOpenStore, secondsLeft } from './lib/auto-open';

const AutoOpenContext = createContext<AutoOpenStore | null>(null);

export function AutoOpenProvider({
  conversationId,
  enabled = true,
  children,
}: {
  conversationId: string;
  /** false = 不自动打开（嵌在画布视图里的对话栏：不能把正在看的画布换掉） */
  enabled?: boolean;
  children: ReactNode;
}) {
  const [store] = useState(createAutoOpenStore);
  useEffect(() => {
    if (!enabled) return;
    return agent.subscribe((e) => {
      if (e.kind === 'reconnected' || e.type !== 'conversation' || e.conversationId !== conversationId) return;
      const { type, payload } = e.event;
      if (type !== 'tool_end' || typeof payload !== 'object' || payload === null) return;
      if (!('name' in payload) || !('content' in payload)) return;
      const key = autoOpenKeyOf(payload.name, payload.content);
      if (key) store.schedule(key, Date.now() + AUTO_OPEN_DELAY_MS);
    });
  }, [conversationId, enabled, store]);
  return <AutoOpenContext.Provider value={store}>{children}</AutoOpenContext.Provider>;
}

const noSubscription = () => () => undefined;

export interface AutoOpenState {
  /** 还有几秒自动打开；没有待打开的为 null */
  seconds: number | null;
  /** 取消自动打开；用户自己点了打开按钮时也调它，免得到点再开一次 */
  cancel: () => void;
}

/** key 见 lib/auto-open.ts 的 videoAutoOpenKey / canvasAutoOpenKey；open 为 null（没有可打开的地方）时不倒计时 */
export function useAutoOpen(key: string, open: (() => void) | null): AutoOpenState {
  const store = useContext(AutoOpenContext);
  const deadline = useSyncExternalStore(store?.subscribe ?? noSubscription, () => (open ? (store?.deadline(key) ?? null) : null));
  const now = useNow(deadline !== null, 250);
  // 到点时调用最新的打开动作（卡片每次渲染都会给一个新的函数）
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  });
  useEffect(() => {
    if (deadline === null || !store) return;
    const timer = setTimeout(
      () => {
        // 已经被取消 / 被另一张同样的卡片打开了：不再开
        if (store.deadline(key) !== deadline) return;
        store.clear(key);
        openRef.current?.();
      },
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deadline, key, store]);
  return {
    seconds: deadline === null ? null : secondsLeft(deadline, now),
    cancel: () => store?.clear(key),
  };
}

/** 卡片底部的倒计时行；没有待打开的不渲染 */
export function AutoOpenNotice({ state }: { state: AutoOpenState }) {
  const { t } = useTranslation();
  if (state.seconds === null) return null;
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground" data-testid="auto-open-notice">
      <span className="tabular-nums" aria-live="polite">
        {t('chat.autoOpen.countdown', { count: state.seconds })}
      </span>
      <Button size="xs" variant="ghost" onClick={state.cancel}>
        {t('chat.autoOpen.cancel')}
      </Button>
    </div>
  );
}
