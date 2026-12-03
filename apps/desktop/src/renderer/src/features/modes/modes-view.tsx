/**
 * 设置 → 模式（对应 Web /settings/modes）：通用卡片 + 创造模式卡片（内置）+ 列表 + 新建 / 从通用复制 / 编辑 / 删除，
 * 编辑器里可预览最终提示词；「用 AI 创建」用创造模式开一个会话，和 AI 一起设计模式；
 * 下方是平台片段（改写内置 {{platform.xxx}} 的正文；新建 / 编辑 / 删除自建的 {{custom.xxx}}）。
 */
import { useQuery } from '@tanstack/react-query';
import { Copy, Plus, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { getModeCatalog, MODE_CATALOG_KEY } from '@/lib/api';
import { CREATOR_MODE_ID } from '../../../../shared/modes';
import { ModeEditor, type ModeEditorTarget } from './components/mode-editor';
import { ModeList } from './components/mode-list';
import { PromptFragments } from './components/prompt-fragments';
import { useOpenModeChat } from './open-mode-chat-context';

export function ModesSettings() {
  const { t } = useTranslation();
  const [editor, setEditor] = useState<ModeEditorTarget | null>(null);
  const catalog = useQuery({ queryKey: MODE_CATALOG_KEY, queryFn: getModeCatalog });
  const openModeChat = useOpenModeChat();

  /** 从通用复制：生效的通用提示词（目录里已含用户覆盖）+ 全部工具 / 连接器 / 技能勾上 */
  const duplicateGeneral = () => {
    const c = catalog.data;
    if (!c) return;
    setEditor({
      kind: 'create',
      initial: {
        name: t('settings.modes.general'),
        systemPrompt: c.generalPrompt,
        toolNames: c.tools.map((x) => x.name),
        mcpServerIds: c.mcpServers.map((x) => x.id),
        skillNames: c.skills.map((x) => x.name),
        defaultModel: null,
        defaultThinkingLevel: null,
        description: null,
        subagentModeIds: [],
      },
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">{t('settings.modes.intro')}</p>
        <div className="flex shrink-0 gap-2">
          {openModeChat && (
            <Button variant="outline" onClick={() => openModeChat({ modeId: CREATOR_MODE_ID })}>
              <Sparkles /> {t('settings.modes.createWithAi')}
            </Button>
          )}
          <Button variant="outline" onClick={duplicateGeneral} disabled={!catalog.data}>
            <Copy /> {t('settings.modes.duplicateGeneral')}
          </Button>
          <Button onClick={() => setEditor({ kind: 'create' })}>
            <Plus /> {t('settings.modes.newMode')}
          </Button>
        </div>
      </div>
      <ModeList
        onEdit={(mode) => setEditor({ kind: 'edit', mode })}
        onEditGeneral={(general) => setEditor({ kind: 'general', general })}
      />
      <ModeEditor target={editor} onClose={() => setEditor(null)} />
      <PromptFragments />
    </div>
  );
}
