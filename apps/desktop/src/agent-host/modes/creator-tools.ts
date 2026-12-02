/**
 * 创造模式专属的三把工具：查看可选项、读取已有模式、保存模式。
 * 不进工具注册表（通用模式取注册表全部工具、自建模式从注册表目录里勾），只由 RunService 在创造模式下挂载——
 * 「只有创造模式能通过 agent 造模式」靠的就是这一点。
 * save_mode 会改变之后对话里 agent 的行为：任何权限档位都要用户确认（RunService 把它并进 interruptOn）。
 * 没有删除：删模式只能在设置页手动做。
 */
import type { Capability } from '@agent-test/agent-core/modes/capabilities';
import type { AgentMode, AgentModeInput } from '@agent-test/agent-core/modes/mode.schema';
import { findUnknownPlaceholders } from '@agent-test/agent-core/modes/prompt-fragments';
import type { ToolCatalogEntry } from '@agent-test/agent-core/modes/tool-registry';
import { type StructuredToolInterface, tool } from '@langchain/core/tools';
import { z } from 'zod';
import {
  GET_MODE_TOOL,
  LIST_MODE_OPTIONS_TOOL,
  SAVE_MODE_TOOL,
  type SaveModeArgs,
  SaveModeArgsSchema,
  type SaveModeResult,
} from '../../shared/modes';
import type { ModeStore } from './mode-store';

export interface CreatorToolDeps {
  modes: ModeStore;
  /** 可勾选的工具（注册表目录，不含本文件的三把） */
  tools: () => ToolCatalogEntry[];
  /** 本会话环境的能力集：标出勾了也装配不了的工具 */
  capabilities: ReadonlySet<Capability>;
  /** 已添加的连接器 */
  connectors: () => { id: string; name: string }[];
  /** 已装且启用的技能 */
  skills: () => Promise<{ name: string; description: string }[]>;
  /** 模式存好了：通知界面刷新模式列表 */
  onSaved: () => void;
}

/** 片段正文的第一行（通常是小标题），给 agent 判断这个片段讲什么 */
function firstLine(text: string): string {
  return (text.split('\n').find((l) => l.trim()) ?? '').replace(/^#+\s*/, '').trim();
}

function modeSummary(m: AgentMode) {
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    toolNames: m.toolNames,
    mcpServerIds: m.mcpServerIds,
    skillNames: m.skillNames,
    subagentModeIds: m.subagentModeIds,
  };
}

const missing = (label: string, names: string[]) => (names.length ? [`${label}：${names.join('、')}`] : []);

export function createCreatorTools(deps: CreatorToolDeps): StructuredToolInterface[] {
  const listOptions = tool(
    async () =>
      JSON.stringify({
        tools: deps.tools().map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          // false = 当前环境提供不了（如没登录 Web 账号）：仍可勾选，具备条件的会话里才生效
          available: (t.requires ?? []).every((c) => deps.capabilities.has(c)),
        })),
        connectors: deps.connectors(),
        skills: await deps.skills(),
        fragments: deps.modes.listFragments().map((f) => ({
          placeholder: `{{${f.id}}}`,
          title: f.title ?? firstLine(f.text),
        })),
        modes: deps.modes.list().map(modeSummary),
      }),
    {
      name: LIST_MODE_OPTIONS_TOOL,
      description:
        '列出设计模式时的全部可选项：可勾选的工具、连接器、技能，可引用的提示词片段占位符，以及用户已有的模式（修改模式或勾子 agent 时用它们的 id）。',
      schema: z.object({}),
    },
  );

  const getMode = tool(
    ({ id }) => {
      const mode = deps.modes.get(id);
      if (!mode) return `找不到 id 为 ${id} 的模式。先用 ${LIST_MODE_OPTIONS_TOOL} 看已有模式的 id。`;
      return JSON.stringify({ ...modeSummary(mode), systemPrompt: mode.systemPrompt });
    },
    {
      name: GET_MODE_TOOL,
      description: '读出一个已有模式的完整配置（含系统提示词全文）。修改模式前先读，在它的基础上改。',
      schema: z.object({ id: z.string().describe(`模式 id，来自 ${LIST_MODE_OPTIONS_TOOL}`) }),
    },
  );

  const saveMode = tool(
    async (args: SaveModeArgs) => {
      try {
        // 勾选项只能来自目录：一次把问题列全，agent 改一轮就能过
        const known = {
          tools: new Set(deps.tools().map((t) => t.name)),
          connectors: new Set(deps.connectors().map((c) => c.id)),
          skills: new Set((await deps.skills()).map((s) => s.name)),
          modes: new Set(deps.modes.list().map((m) => m.id)),
        };
        const problems = [
          ...missing('目录里没有的工具', args.toolNames.filter((n) => !known.tools.has(n))),
          ...missing('不存在的连接器 id', args.mcpServerIds.filter((n) => !known.connectors.has(n))),
          ...missing('没安装或未启用的技能', args.skillNames.filter((n) => !known.skills.has(n))),
          ...missing('不存在的子 agent 模式 id', args.subagentModeIds.filter((n) => !known.modes.has(n))),
          ...missing(
            '提示词里未知的片段占位符',
            findUnknownPlaceholders(args.systemPrompt, Object.keys(deps.modes.customFragments())),
          ),
        ];
        const existing = args.id === undefined ? null : deps.modes.get(args.id);
        if (args.id !== undefined && !existing) problems.push(`要修改的模式不存在：${args.id}`);
        if (problems.length) {
          return `保存失败，没有保存任何内容。${problems.join('；')}。请用 ${LIST_MODE_OPTIONS_TOOL} 核对后重试。`;
        }
        const input: AgentModeInput = {
          name: args.name,
          // 没传用途说明：修改时保持原值（新建为空）；传了空串 = 清空
          description: args.description === undefined ? (existing?.description ?? null) : args.description.trim() || null,
          systemPrompt: args.systemPrompt,
          toolNames: args.toolNames,
          mcpServerIds: args.mcpServerIds,
          skillNames: args.skillNames,
          subagentModeIds: args.subagentModeIds,
          // agent 不碰默认模型 / 思考档位：新建留空，修改保持原值
          defaultModel: existing?.defaultModel ?? null,
          defaultThinkingLevel: existing?.defaultThinkingLevel ?? null,
        };
        const mode = existing ? deps.modes.update(existing.id, input) : deps.modes.create(input);
        deps.onSaved();
        const result: SaveModeResult = { status: 'saved', id: mode.id, name: mode.name, created: !existing };
        return JSON.stringify(result);
      } catch (e) {
        const reason = e instanceof z.ZodError ? z.prettifyError(e) : e instanceof Error ? e.message : String(e);
        return `保存失败，没有保存任何内容。${reason}`;
      }
    },
    {
      name: SAVE_MODE_TOOL,
      description:
        '保存一个模式：不带 id 是新建，带 id 是修改已有模式（传完整配置，没让改的字段原样带回）。保存前用户会看到确认卡片；被拒绝就停下按用户意见修改，不要换个名字重试。',
      schema: SaveModeArgsSchema,
    },
  );

  return [listOptions, getMode, saveMode];
}
