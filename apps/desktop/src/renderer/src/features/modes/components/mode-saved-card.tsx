/**
 * 对话里的「模式已保存」卡片：创造模式的 agent 调 save_mode 成功后在工具 chip 之后出现，
 * 「用它新建会话」用这个模式开一个空白会话（当前会话留在创造模式，不满意可以回来接着改）。
 */
import { useQuery } from '@tanstack/react-query';
import { MessageSquarePlus, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { listModes, MODES_QUERY_KEY } from '@/lib/api';
import type { SaveModeResult } from '../lib/save-mode-result';
import { useOpenModeChat } from '../open-mode-chat-context';

export function ModeSavedCard({ info }: { info: SaveModeResult }) {
  const { t } = useTranslation();
  const open = useOpenModeChat();
  const modes = useQuery({ queryKey: MODES_QUERY_KEY, queryFn: listModes });
  const current = modes.data?.find((m) => m.id === info.id);
  // 列表到了却找不到：保存之后又被删了
  const deleted = modes.data !== undefined && !current;
  return (
    <div className="flex max-w-md items-center gap-3 rounded-lg border bg-card px-3 py-2.5" data-testid="mode-saved-card">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
        <SlidersHorizontal className="size-4 text-muted-foreground" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{current?.name ?? info.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {deleted ? t('chat.modeSaved.deleted') : t(info.created ? 'chat.modeSaved.created' : 'chat.modeSaved.updated')}
        </p>
      </div>
      {open && !deleted && (
        <Button size="sm" variant="outline" className="shrink-0" onClick={() => open({ modeId: info.id })}>
          <MessageSquarePlus />
          {t('chat.modeSaved.start')}
        </Button>
      )}
    </div>
  );
}
