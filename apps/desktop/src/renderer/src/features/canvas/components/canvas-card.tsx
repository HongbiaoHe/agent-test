/**
 * 对话里的画布卡片：agent 的 create_canvas / open_canvas 成功后在工具 chip 之后出现，
 * 「打开画布」把本对话的当前画布切到这一块并进入画布视图（右侧对话栏就是本对话）。
 * 工具刚跑完（实时到达）时倒计时 5 秒自动打开，卡片底部可以取消；回放历史时不自动打开。
 */
import { Network, SquarePen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { AutoOpenNotice, useAutoOpen } from '@/features/chat/auto-open';
import { canvasAutoOpenKey } from '@/features/chat/lib/auto-open';
import { agent } from '@/lib/agent-client';
import { useOpenCanvas } from '../open-canvas-context';
import type { CanvasCardInfo } from '../lib/tool-result';

export function CanvasCard({ conversationId, info }: { conversationId: string; info: CanvasCardInfo }) {
  const { t } = useTranslation();
  const open = useOpenCanvas();
  const title = info.title ?? t('canvas.list.untitled');
  // 自动打开只是把这块画布显示出来：agent 刚建 / 刚打开的就是对话的当前画布，不用再切绑定
  // （用户手动点才切：对话里可能有好几张画布卡片，点哪张就把哪块设成当前画布）
  const autoOpen = useAutoOpen(canvasAutoOpenKey(info.canvasId), open ? () => open({ canvasId: info.canvasId, conversationId }) : null);
  return (
    <div className="max-w-md space-y-1.5 rounded-lg border bg-card px-3 py-2.5" data-testid="canvas-card">
      <div className="flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
          <Network className="size-4 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{title}</p>
          {info.nodes !== undefined && (
            <p className="truncate text-xs text-muted-foreground tabular-nums">
              {t('canvas.card.nodes', { count: info.nodes })}
            </p>
          )}
        </div>
        {open && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={() => {
              // 自己点开了：不用再等倒计时
              autoOpen.cancel();
              // 用户点开 = 把本对话的当前画布切到这一块（agent 之后操作的就是它）
              agent.call('conversations.setCanvas', { conversationId, canvasId: info.canvasId }).then(
                () => open({ canvasId: info.canvasId, conversationId }),
                (e: unknown) => toast.error(e instanceof Error ? e.message : String(e)),
              );
            }}
          >
            <SquarePen />
            {t('canvas.card.open')}
          </Button>
        )}
      </div>
      <AutoOpenNotice state={autoOpen} />
    </div>
  );
}
