import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Capability } from '@agent-test/agent-core/modes/capabilities';
import { findUnknownPlaceholders } from '@agent-test/agent-core/modes/prompt-fragments';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  CREATOR_MODE_ID,
  GET_MODE_TOOL,
  LIST_MODE_OPTIONS_TOOL,
  SAVE_MODE_TOOL,
  SaveModeResultSchema,
} from '../../shared/modes';
import { openDatabase } from '../db/database';
import { CREATOR_MODE, CREATOR_MODE_PROMPT, findMode } from './creator-mode';
import { createCreatorTools } from './creator-tools';
import { ModeStore } from './mode-store';

let dir: string;
let store: ModeStore;
let saved: number;
let tools: StructuredToolInterface[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'spark-creator-'));
  store = new ModeStore(openDatabase(join(dir, 'spark.db')));
  saved = 0;
  tools = createCreatorTools({
    modes: store,
    tools: () => [
      { name: 'generate_image', title: '生图', description: '生成图片', requires: ['media_api'] },
      { name: 'preview_page', title: '预览网页', description: '预览 HTML', requires: ['workspace'] },
    ],
    capabilities: new Set<Capability>(['workspace']),
    connectors: () => [{ id: 'srv-1', name: 'Notion' }],
    skills: () => Promise.resolve([{ name: 'copywriter', description: '写文案' }]),
    onSaved: () => {
      saved++;
    },
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`没有工具 ${name}`);
  return z.string().parse(await t.invoke(args));
};

const draft = {
  name: '周报助手',
  description: '写周报',
  systemPrompt: '你是周报助手。\n\n{{platform.language}}',
  toolNames: ['preview_page'],
  mcpServerIds: ['srv-1'],
  skillNames: ['copywriter'],
  subagentModeIds: [] as string[],
};

describe('创造模式的配置', () => {
  it('提示词里的占位符都是内置片段；保留 id 解析成内置配置，别的 id 查库', () => {
    expect(findUnknownPlaceholders(CREATOR_MODE_PROMPT, [])).toEqual([]);
    expect(findMode(store, CREATOR_MODE_ID)).toBe(CREATOR_MODE);
    expect(findMode(store, null)).toBeNull();
    expect(findMode(store, 'deleted-id')).toBeNull();
    const mine = store.create({ ...draft, defaultModel: null, defaultThinkingLevel: null });
    expect(findMode(store, mine.id)?.name).toBe('周报助手');
  });

  it('不在库里：列表里没有它，不能被编辑、删除，也不能被勾成子 agent', () => {
    expect(store.list()).toEqual([]);
    const input = { ...draft, defaultModel: null, defaultThinkingLevel: null };
    expect(() => store.update(CREATOR_MODE_ID, input)).toThrow();
    expect(() => store.remove(CREATOR_MODE_ID)).toThrow();
    expect(() => store.create({ ...input, subagentModeIds: [CREATOR_MODE_ID] })).toThrow();
  });
});

describe('list_mode_options / get_mode', () => {
  it('列出可勾选的工具（标出本环境装配不了的）、连接器、技能、片段占位符与已有模式', async () => {
    store.createFragment({ id: 'custom.brand', title: '品牌口吻', text: '语气亲切。' });
    const mine = store.create({ ...draft, defaultModel: null, defaultThinkingLevel: null });
    const out = z
      .object({
        tools: z.array(z.object({ name: z.string(), available: z.boolean() })),
        connectors: z.array(z.object({ id: z.string(), name: z.string() })),
        skills: z.array(z.object({ name: z.string() })),
        fragments: z.array(z.object({ placeholder: z.string() })),
        modes: z.array(z.object({ id: z.string(), name: z.string() })),
      })
      .parse(JSON.parse(await call(LIST_MODE_OPTIONS_TOOL, {})));
    expect(out.tools).toEqual([
      expect.objectContaining({ name: 'generate_image', available: false }),
      expect.objectContaining({ name: 'preview_page', available: true }),
    ]);
    expect(out.connectors).toEqual([{ id: 'srv-1', name: 'Notion' }]);
    expect(out.skills.map((s) => s.name)).toEqual(['copywriter']);
    expect(out.fragments.map((f) => f.placeholder)).toEqual([
      '{{platform.language}}',
      '{{platform.slash_command}}',
      '{{platform.skill_loading}}',
      '{{platform.injection_guard}}',
      '{{custom.brand}}',
    ]);
    expect(out.modes).toEqual([expect.objectContaining({ id: mine.id, name: '周报助手' })]);
  });

  it('get_mode 读出完整配置；不存在的 id（含创造模式自己）说明找不到', async () => {
    const mine = store.create({ ...draft, defaultModel: null, defaultThinkingLevel: null });
    const got = z
      .object({ id: z.string(), systemPrompt: z.string(), toolNames: z.array(z.string()) })
      .parse(JSON.parse(await call(GET_MODE_TOOL, { id: mine.id })));
    expect(got).toEqual({ id: mine.id, systemPrompt: draft.systemPrompt, toolNames: ['preview_page'] });
    expect(await call(GET_MODE_TOOL, { id: CREATOR_MODE_ID })).toContain('找不到');
  });
});

describe('save_mode', () => {
  it('新建：落库、默认模型留空、通知界面刷新，结果带新模式的 id', async () => {
    const result = SaveModeResultSchema.parse(JSON.parse(await call(SAVE_MODE_TOOL, draft)));
    expect(result).toMatchObject({ status: 'saved', name: '周报助手', created: true });
    expect(store.require(result.id)).toMatchObject({
      ...draft,
      defaultModel: null,
      defaultThinkingLevel: null,
    });
    expect(saved).toBe(1);
  });

  it('修改：只改传入的字段，默认模型与思考档位保持原值', async () => {
    const mine = store.create({ ...draft, defaultModel: 'conn/model-x', defaultThinkingLevel: 'high' });
    const result = SaveModeResultSchema.parse(
      JSON.parse(await call(SAVE_MODE_TOOL, { ...draft, id: mine.id, name: '周报助手 v2', toolNames: [] })),
    );
    expect(result).toEqual({ status: 'saved', id: mine.id, name: '周报助手 v2', created: false });
    expect(store.list()).toHaveLength(1);
    expect(store.require(mine.id)).toMatchObject({
      name: '周报助手 v2',
      toolNames: [],
      defaultModel: 'conn/model-x',
      defaultThinkingLevel: 'high',
    });
  });

  it('修改时没传用途说明：保持原值；传空串：清空', async () => {
    const mine = store.create({ ...draft, defaultModel: null, defaultThinkingLevel: null });
    const { description: _omitted, ...withoutDescription } = draft;
    await call(SAVE_MODE_TOOL, { ...withoutDescription, id: mine.id });
    expect(store.require(mine.id).description).toBe('写周报');
    await call(SAVE_MODE_TOOL, { ...draft, id: mine.id, description: '  ' });
    expect(store.require(mine.id).description).toBeNull();
  });

  it('目录里没有的工具 / 连接器 / 技能、未知占位符、不存在的子 agent：一次列全并拒绝，不落库', async () => {
    const out = await call(SAVE_MODE_TOOL, {
      ...draft,
      systemPrompt: '{{platform.nope}}',
      // save_mode 自己不在目录里：自建模式勾不到它
      toolNames: ['preview_page', SAVE_MODE_TOOL],
      mcpServerIds: ['srv-9'],
      skillNames: ['ghost-skill'],
      subagentModeIds: ['no-such-mode'],
    });
    expect(out).toContain('保存失败');
    for (const bad of [SAVE_MODE_TOOL, 'srv-9', 'ghost-skill', 'platform.nope', 'no-such-mode']) {
      expect(out).toContain(bad);
    }
    expect(store.list()).toEqual([]);
    expect(saved).toBe(0);
  });

  it('修改不存在的模式（含创造模式自己）、把创造模式勾成子 agent：拒绝', async () => {
    expect(await call(SAVE_MODE_TOOL, { ...draft, id: 'gone' })).toContain('保存失败');
    expect(await call(SAVE_MODE_TOOL, { ...draft, id: CREATOR_MODE_ID })).toContain('保存失败');
    expect(await call(SAVE_MODE_TOOL, { ...draft, subagentModeIds: [CREATOR_MODE_ID] })).toContain('保存失败');
    expect(store.list()).toEqual([]);
    expect(saved).toBe(0);
  });

  it('名称为空 / 提示词为空：拒绝并说明原因', async () => {
    expect(await call(SAVE_MODE_TOOL, { ...draft, name: '  ' })).toContain('保存失败');
    expect(await call(SAVE_MODE_TOOL, { ...draft, systemPrompt: '' })).toContain('保存失败');
    expect(store.list()).toEqual([]);
  });
});
