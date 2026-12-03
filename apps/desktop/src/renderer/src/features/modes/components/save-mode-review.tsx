/**
 * save_mode 的确认内容（审批面板里代替通用的参数 key-value 列表）：模式名、用途说明、勾选的工具 / 连接器 /
 * 技能 / 子 agent（显示名称而不是 id）、完整系统提示。修改已有模式时标出改了哪些字段、勾选项的增减，
 * 并能展开看原来的系统提示。
 */
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { getModeCatalog, listModes, MODE_CATALOG_KEY, MODES_QUERY_KEY } from '@/lib/api';
import type { SaveModeArgs } from '../../../../../shared/modes';
import { diffList, isListChanged, type ListDiff } from '../lib/save-mode-diff';

const PROMPT_CLASS = 'rounded-lg border bg-background px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap';

export function SaveModeReview({ args }: { args: SaveModeArgs }) {
  const { t } = useTranslation();
  const modes = useQuery({ queryKey: MODES_QUERY_KEY, queryFn: listModes });
  const catalog = useQuery({ queryKey: MODE_CATALOG_KEY, queryFn: getModeCatalog });
  const before = args.id === undefined ? null : (modes.data?.find((m) => m.id === args.id) ?? null);
  // 带了 id 但列表里没有：模式已被删，批准后工具会报保存失败
  const missing = args.id !== undefined && modes.data !== undefined && !before;

  const toolTitle = (name: string) => catalog.data?.tools.find((x) => x.name === name)?.title ?? name;
  const connectorName = (id: string) => catalog.data?.mcpServers.find((x) => x.id === id)?.name ?? id;
  const modeName = (id: string) => modes.data?.find((m) => m.id === id)?.name ?? id;
  // 没传用途说明：修改时保持原值（与 save_mode 的落库口径一致）
  const description = args.description === undefined ? (before?.description ?? '') : args.description.trim();

  return (
    <div className="space-y-2.5 text-sm" data-testid="save-mode-review">
      <p className="font-medium">
        {before
          ? t('chat.approval.saveMode.updateTitle', { name: before.name })
          : t('chat.approval.saveMode.createTitle')}
      </p>
      {missing && (
        <p className="text-xs text-destructive" role="alert">
          {t('chat.approval.saveMode.missing')}
        </p>
      )}
      <Field label={t('chat.approval.saveMode.name')} changed={!!before && before.name !== args.name.trim()}>
        <p>{args.name}</p>
      </Field>
      <Field
        label={t('chat.approval.saveMode.description')}
        changed={!!before && (before.description ?? '') !== description}
      >
        <p className={description ? undefined : 'text-muted-foreground'}>
          {description || t('chat.approval.saveMode.none')}
        </p>
      </Field>
      <ListField
        label={t('chat.approval.saveMode.tools')}
        diff={diffList(before?.toolNames ?? null, args.toolNames)}
        labelOf={toolTitle}
      />
      <ListField
        label={t('chat.approval.saveMode.connectors')}
        diff={diffList(before?.mcpServerIds ?? null, args.mcpServerIds)}
        labelOf={connectorName}
      />
      <ListField
        label={t('chat.approval.saveMode.skills')}
        diff={diffList(before?.skillNames ?? null, args.skillNames)}
        labelOf={(name) => name}
      />
      <ListField
        label={t('chat.approval.saveMode.subagents')}
        diff={diffList(before?.subagentModeIds ?? null, args.subagentModeIds)}
        labelOf={modeName}
      />
      <Field
        stacked
        label={t('chat.approval.saveMode.prompt')}
        changed={!!before && before.systemPrompt !== args.systemPrompt}
      >
        <pre className={PROMPT_CLASS}>{args.systemPrompt}</pre>
        {before && before.systemPrompt !== args.systemPrompt && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer py-1">{t('chat.approval.saveMode.previousPrompt')}</summary>
            <pre className={PROMPT_CLASS}>{before.systemPrompt}</pre>
          </details>
        )}
      </Field>
    </div>
  );
}

/**
 * 一个字段：标签 + 内容 +「已修改」标记。短字段（名称、勾选项）标签与内容排在一行，省下高度留给提示词；
 * stacked = 内容另起一行（系统提示）。
 */
function Field({
  label,
  changed,
  stacked = false,
  children,
}: {
  label: string;
  changed: boolean;
  stacked?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const labelNode = <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{label}</span>;
  const changedNode = changed && <Badge variant="outline">{t('chat.approval.saveMode.changed')}</Badge>;
  if (stacked) {
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-1.5">
          {labelNode}
          {changedNode}
        </div>
        {children}
      </div>
    );
  }
  return (
    <div className="flex items-baseline gap-3">
      <div className="w-20 shrink-0">{labelNode}</div>
      <div className="min-w-0 flex-1">{children}</div>
      {changedNode}
    </div>
  );
}

/** 勾选项：保留的灰底，新增的绿色带 +，移除的红色带删除线 */
function ListField({ label, diff, labelOf }: { label: string; diff: ListDiff; labelOf: (key: string) => string }) {
  const { t } = useTranslation();
  const empty = diff.kept.length + diff.added.length + diff.removed.length === 0;
  return (
    <Field label={label} changed={isListChanged(diff)}>
      {empty ? (
        <p className="text-muted-foreground">{t('chat.approval.saveMode.none')}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {diff.kept.map((key) => (
            <Badge key={key} variant="secondary">
              {labelOf(key)}
            </Badge>
          ))}
          {diff.added.map((key) => (
            <Badge key={key} variant="outline" className="border-success/40 text-success">
              <span aria-hidden>+</span>
              <span className="sr-only">{t('chat.approval.saveMode.added')}</span>
              {labelOf(key)}
            </Badge>
          ))}
          {diff.removed.map((key) => (
            <Badge key={key} variant="destructive">
              <span className="sr-only">{t('chat.approval.saveMode.removed')}</span>
              <span className="line-through">{labelOf(key)}</span>
            </Badge>
          ))}
        </div>
      )}
    </Field>
  );
}
