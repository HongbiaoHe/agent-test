/**
 * 创造模式（假模型，不联网）：只有它的 agent 拿得到模式工具；保存模式在任何权限档位都要用户确认。
 * 断言的是「模型手里有什么」：监听假模型的 bindTools 拿到绑给它的工具名，从调用记录里取系统提示。
 */
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { fakeModel } from '@langchain/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CREATOR_MODE_ID, GET_MODE_TOOL, LIST_MODE_OPTIONS_TOOL, SAVE_MODE_TOOL } from '../../shared/modes';
import { NodeSqliteSaver } from '../db/checkpointer';
import { ConversationRepo } from '../db/conversations';
import { type Db, openDatabase } from '../db/database';
import { LlmStore } from '../llm/llm-store';
import { McpStore } from '../mcp/mcp-store';
import { ModeStore } from '../modes/mode-store';
import { SAVE_SKILL_TOOL } from '../skills/save-skill.tool';
import { SkillStore } from '../skills/skill-store';
import { RunService } from './run-service';
import { buildDesktopRegistry } from './tool-registry';

type FakeModel = ReturnType<typeof fakeModel>;

const MODE_TOOLS = [LIST_MODE_OPTIONS_TOOL, GET_MODE_TOOL, SAVE_MODE_TOOL];

let dir: string;
let db: Db;
let repo: ConversationRepo;
let modes: ModeStore;
let modesChanged: number;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'spark-creator-run-')));
  db = openDatabase(join(dir, 'spark.db'));
  repo = new ConversationRepo(db, () => join(dir, 'ws'));
  modes = new ModeStore(db);
  modesChanged = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function buildRuns(model: FakeModel): RunService {
  const llm = new LlmStore(db, () => 'test-key');
  const conn = llm.createConnection({ name: 'Fake', protocol: 'gemini', baseUrl: 'https://example.invalid', presetId: 'gemini' });
  llm.addManualModel(conn.id, 'fake-model');
  llm.setDefaultModel(`${conn.id}/fake-model`);
  const skills = new SkillStore(db, join(dir, 'skills-lib'));
  return new RunService({
    repo,
    checkpointer: new NodeSqliteSaver(db),
    skills,
    mcp: new McpStore(db, 'http://127.0.0.1:1/cb', () => Promise.resolve()),
    modes,
    registry: buildDesktopRegistry({ webApi: null, skills, skillsChanged: () => undefined, background: () => null }),
    config: () => ({ workspaceDir: join(dir, 'ws'), runtimeRoot: join(dir, 'runtime') }),
    llm,
    resolveModel: () => Promise.resolve({ model, keepsNativeBlocks: false }),
    emit: () => undefined,
    listChanged: () => undefined,
    modesChanged: () => {
      modesChanged++;
    },
  });
}

async function waitStatus(runs: RunService, id: string, wanted: string[], ms = 20_000): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const s = repo.require(id).status;
    if (wanted.includes(s) && !runs.isRunning(id)) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  const errors = repo.messages(id).filter((m) => m.type === 'error').map((m) => JSON.stringify(m.content));
  throw new Error(`等待状态 ${wanted.join('/')} 超时，当前 ${repo.require(id).status} ${errors.join(' ')}`);
}

const named = z.array(z.object({ name: z.string() }));
/** 监听绑给模型的工具；返回的函数给出最近一次绑定的工具名 */
function watchTools(model: FakeModel): () => string[] {
  const spy = vi.spyOn(model, 'bindTools');
  return () => named.parse(spy.mock.calls.at(-1)?.[0]).map((t) => t.name);
}
const systemPromptAt = (model: FakeModel, n: number): string =>
  model.calls[n]?.messages.find((m) => m.getType() === 'system')?.text ?? '';

const draft = {
  name: '周报助手',
  description: '写周报',
  systemPrompt: '你是周报助手。\n\n{{platform.language}}',
  toolNames: ['preview_page'],
  mcpServerIds: [] as string[],
  skillNames: [] as string[],
  subagentModeIds: [] as string[],
};
const saveCall = { name: SAVE_MODE_TOOL, args: draft, id: 'save-1' };

describe('创造模式的装配', () => {
  it('创造模式：有三把模式工具与保存技能，没有业务工具；系统提示是创造模式的', async () => {
    const model = fakeModel().respond(new AIMessage('你想做什么模式？'));
    const boundNames = watchTools(model);
    const runs = buildRuns(model);
    const c = repo.create(null, { permission: 'ask' }, CREATOR_MODE_ID);
    await runs.start(c.id, '帮我做一个周报模式', []);
    expect(await waitStatus(runs, c.id, ['done', 'failed'])).toBe('done');
    const names = boundNames();
    expect(names).toEqual(expect.arrayContaining([...MODE_TOOLS, SAVE_SKILL_TOOL, 'ask_user', 'read_file']));
    expect(names).not.toContain('preview_page');
    expect(names).not.toContain('create_video_project');
    expect(systemPromptAt(model, 0)).toContain('创造模式');
    // 提示词里的平台片段已展开，没有残留占位符
    expect(systemPromptAt(model, 0)).toContain('## 回复语言');
    expect(systemPromptAt(model, 0)).not.toMatch(/\{\{\s*platform\./);
  });

  it('通用模式与自建模式：拿不到模式工具', async () => {
    const general = fakeModel().respond(new AIMessage('好的'));
    const generalBound = watchTools(general);
    const runs = buildRuns(general);
    const c = repo.create(null, { permission: 'ask' });
    await runs.start(c.id, '你好', []);
    expect(await waitStatus(runs, c.id, ['done', 'failed'])).toBe('done');
    const generalNames = generalBound();
    expect(generalNames).toContain('preview_page');
    for (const name of MODE_TOOLS) expect(generalNames).not.toContain(name);

    // 自建模式硬勾 save_mode（绕过设置页直接写库）：注册表里没有它，装配不出来
    const custom = fakeModel().respond(new AIMessage('好的'));
    const customBound = watchTools(custom);
    const runs2 = buildRuns(custom);
    const mine = modes.create({ ...draft, toolNames: [SAVE_MODE_TOOL], defaultModel: null, defaultThinkingLevel: null });
    const c2 = repo.create(null, { permission: 'ask' }, mine.id);
    await runs2.start(c2.id, '你好', []);
    expect(await waitStatus(runs2, c2.id, ['done', 'failed'])).toBe('done');
    const customNames = customBound();
    expect(customNames).toContain('read_file');
    for (const name of MODE_TOOLS) expect(customNames).not.toContain(name);
  });
});

describe('创造模式里保存模式', () => {
  it('自动档位也要确认：停在审批时还没落库；批准后才保存并通知界面', async () => {
    const runs = buildRuns(fakeModel().respondWithTools([saveCall]).respond(new AIMessage('保存好了')));
    const c = repo.create(null, { permission: 'auto' }, CREATOR_MODE_ID);
    await runs.start(c.id, '做一个周报模式', []);
    expect(await waitStatus(runs, c.id, ['waiting_approval', 'done', 'failed'])).toBe('waiting_approval');
    expect(JSON.stringify(repo.lastOfType(c.id, 'control_request')?.content)).toContain(SAVE_MODE_TOOL);
    expect(modes.list()).toEqual([]);

    runs.resume(c.id, [{ type: 'approve' }]);
    expect(await waitStatus(runs, c.id, ['done', 'failed', 'waiting_approval'])).toBe('done');
    expect(modes.list()).toEqual([expect.objectContaining({ name: '周报助手', toolNames: ['preview_page'] })]);
    expect(modesChanged).toBe(1);
  });

  it('拒绝：不保存', async () => {
    const runs = buildRuns(fakeModel().respondWithTools([saveCall]).respond(new AIMessage('好，我再改改')));
    const c = repo.create(null, { permission: 'auto' }, CREATOR_MODE_ID);
    await runs.start(c.id, '做一个周报模式', []);
    expect(await waitStatus(runs, c.id, ['waiting_approval', 'done', 'failed'])).toBe('waiting_approval');
    runs.resume(c.id, [{ type: 'reject', message: '名字不好' }]);
    expect(await waitStatus(runs, c.id, ['done', 'failed', 'waiting_approval'])).toBe('done');
    expect(modes.list()).toEqual([]);
    expect(modesChanged).toBe(0);
  });

  it('通用模式里模型硬调 save_mode：没有这个工具，不弹确认、不落库', async () => {
    const runs = buildRuns(fakeModel().respondWithTools([saveCall]).respond(new AIMessage('做不到')));
    const c = repo.create(null, { permission: 'auto' });
    await runs.start(c.id, '做一个周报模式', []);
    expect(await waitStatus(runs, c.id, ['waiting_approval', 'done', 'failed'])).not.toBe('waiting_approval');
    expect(modes.list()).toEqual([]);
    expect(modesChanged).toBe(0);
  });
});
