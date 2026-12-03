/**
 * 创造模式：唯一的内置模式（agent-host 与 renderer 共用的常量）。
 * 它不在 agent_mode 表里，会话的 mode_id 存这个保留 id；提示词与工具写死在 agent-host/modes/creator-mode.ts。
 */
import { z } from 'zod';

/** 保留 id（用户模式的 id 是 UUID，不会带冒号，撞不上） */
export const CREATOR_MODE_ID = 'builtin:creator';

/** 创造模式自带的技能：缺合适的技能时当场写一个再勾进新模式（/ 补全也按这份过滤） */
export const CREATOR_MODE_SKILLS: readonly string[] = ['create-skills'];

/** 只有创造模式才有的三把工具：不进工具注册表，通用模式与自建模式都拿不到 */
export const LIST_MODE_OPTIONS_TOOL = 'list_mode_options';
export const GET_MODE_TOOL = 'get_mode';
export const SAVE_MODE_TOOL = 'save_mode';

/**
 * save_mode 的参数（工具 schema、确认卡片共用）。不用 z.record（Gemini 的工具 schema 不支持）。
 * 默认模型 / 思考档位不在其中：agent 不碰，新建留空、修改保持原值。
 */
export const SaveModeArgsSchema = z.object({
  id: z.string().optional().describe('要修改的已有模式 id（来自 list_mode_options）；新建模式时不要传'),
  name: z.string().describe('模式名：简短，一眼看出用途，≤100 字符，如「周报助手」'),
  description: z
    .string()
    .optional()
    .describe('用途说明（≤500 字符）：一句话写清这个模式做什么、什么时候用；它被别的模式当子 agent 时据此委派'),
  systemPrompt: z.string().describe('完整的系统提示词正文（Markdown）；平台片段用 {{platform.xxx}} / {{custom.xxx}} 占位符引用'),
  toolNames: z.array(z.string()).describe('勾选的工具名，只能用 list_mode_options 里的 name；不需要就传空数组'),
  mcpServerIds: z.array(z.string()).describe('勾选的连接器 id，只能用 list_mode_options 里的 id；不需要就传空数组'),
  skillNames: z.array(z.string()).describe('勾选的技能名，只能用 list_mode_options 里的 name；不需要就传空数组'),
  subagentModeIds: z
    .array(z.string())
    .describe('当子 agent 的其它模式 id，只能用 list_mode_options 里已有模式的 id；不需要就传空数组'),
});
export type SaveModeArgs = z.output<typeof SaveModeArgsSchema>;

/** save_mode 成功时的工具结果（LangChain 序列化成 JSON 字符串）；对话里据此出「用它新建会话」卡片 */
export const SaveModeResultSchema = z.object({
  status: z.literal('saved'),
  id: z.string().min(1),
  name: z.string().min(1),
  /** true = 新建；false = 修改了已有模式 */
  created: z.boolean(),
});
export type SaveModeResult = z.output<typeof SaveModeResultSchema>;
