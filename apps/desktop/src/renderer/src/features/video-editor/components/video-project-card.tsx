/**
 * 对话里的剪辑工程卡片：create_video_project 成功后在工具 chip 之后出现（同网页预览卡片），
 * 显示工程名、时长、各轨数量与提示数；「打开剪辑器」切到剪辑器视图。
 * 工具刚跑完（实时到达）时倒计时 5 秒自动打开，卡片底部可以取消；回放历史时不自动打开。
 */
import { Clapperboard, SquarePen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { AutoOpenNotice, useAutoOpen } from '@/features/chat/auto-open';
import { videoAutoOpenKey } from '@/features/chat/lib/auto-open';
import { useOpenVideoEditor } from '../open-editor-context';
import { formatTime } from '../lib/timeline';
import type { VideoProjectCardInfo } from '../lib/tool-result';

export function VideoProjectCard({ conversationId, info }: { conversationId: string; info: VideoProjectCardInfo }) {
  const { t } = useTranslation();
  const open = useOpenVideoEditor();
  const openEditor = open ? () => open({ conversationId, path: info.path }) : null;
  const autoOpen = useAutoOpen(videoAutoOpenKey(info.path), openEditor);
  const stats = [
    formatTime(info.duration),
    t('video.card.videoClips', { count: info.videoClips }),
    t('video.card.audioClips', { count: info.audioClips }),
    t('video.card.subtitles', { count: info.subtitles }),
  ];
  return (
    <div className="max-w-md space-y-1.5 rounded-lg border bg-card px-3 py-2.5" data-testid="video-project-card">
      <div className="flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
          <Clapperboard className="size-4 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{info.name}</p>
          <p className="truncate text-xs text-muted-foreground tabular-nums">
            {stats.join(' · ')}
            {info.warnings.length > 0 && (
              <span className="text-warning"> · {t('video.card.warnings', { count: info.warnings.length })}</span>
            )}
          </p>
        </div>
        {openEditor && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            title={info.path}
            onClick={() => {
              // 自己点开了：不用再等倒计时
              autoOpen.cancel();
              openEditor();
            }}
          >
            <SquarePen />
            {t('video.card.open')}
          </Button>
        )}
      </div>
      <AutoOpenNotice state={autoOpen} />
    </div>
  );
}
