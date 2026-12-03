/**
 * agent-host 入口（Electron utilityProcess）：持有 SQLite、checkpointer、RunService、技能库、MCP。
 *
 * - main 经 parentPort 发 `config`（设置 + 本账号各 API 连接的 Key）与 `port`（转交给 renderer 的 MessagePort）；
 *   Key 只在本进程内存里（main 用系统钥匙串加密保存），改 Key 时 main 重发 config、不用重启；每条 config
 *   处理完回一条 config-applied（main 据此确认新 Key 已生效，再让界面去拉模型列表）；
 * - MCP 加密密钥 / 代理 / userData 目录经 env 在 fork 时注入；
 * - 启动时把上次没跑完（status=running）的会话标成失败并追加「运行中断」消息（崩溃 / 强退的收尾）。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MessagePortMain } from 'electron';
import { z } from 'zod';
import type { HostControlMessage, HostTrashRequest } from '../shared/desktop';
import { LANGUAGE_PREFERENCES, LOCALES } from '../shared/i18n/locales';
import { type HostEvent, isMethod, type RpcResponse } from '../shared/rpc';
import { NodeSqliteSaver } from './db/checkpointer';
import { ConversationRepo } from './db/conversations';
import { openDatabase, reclaimFreeSpace } from './db/database';
import { LEGACY_PRESETS, migrateLegacyModels } from './llm/legacy-migration';
import { LlmStore } from './llm/llm-store';
import { createModelResolver } from './llm/model-resolver';
import { McpStore } from './mcp/mcp-store';
import { ModeStore } from './modes/mode-store';
import { PendingStore } from './pending/pending-store';
import { createOAuthCallbackServer, OAUTH_REDIRECT_URI } from './mcp/oauth-callback';
import { installEnvProxy } from './proxy';
import { BackgroundService } from './background/background-service';
import { setHostLocale } from './i18n';
import { createHandlers, dispatch } from './rpc-server';
import { RunService } from './run/run-service';
import { buildDesktopRegistry } from './run/tool-registry';
import { SkillStore } from './skills/skill-store';
import { ConversationFiles } from './storage/conversation-files';
import { StorageService } from './storage/storage-service';
import { ffmpegBinaries } from './video/ffmpeg-paths';
import { CanvasWatcher } from './canvas/canvas-watcher';
import { VideoService } from './video/video-service';
import { VideoSnapshots } from './video/snapshots';
import { ThumbnailService } from './video/thumbnails';
import { WebApi } from './web-media/web-api';
import { ProcessTracker } from './workspace/process-tracker';

const log = (msg: string) => console.log(`[agent-host] ${msg}`);

const startupLocale = z.enum(LOCALES).safeParse(process.env.SPARK_LOCALE);
if (startupLocale.success) setHostLocale(startupLocale.data);

const userData = process.env.SPARK_USER_DATA;
if (!userData) throw new Error('SPARK_USER_DATA 未设置（应由 main 进程注入）');
// 当前账号的数据目录（会话 / 技能 / 连接器按用户隔离；访客 = userData 本身），见 main/store.ts profileDir
const profileDir = process.env.SPARK_PROFILE_DIR ?? userData;
mkdirSync(profileDir, { recursive: true });
if (installEnvProxy()) log('已启用环境代理');
log(`数据目录：${profileDir === userData ? '访客空间' : profileDir}`);

const dbFile = join(profileDir, 'spark.db');
const db = openDatabase(dbFile);
// 默认工作区来自 main 发来的配置；配置到达前不会有 renderer 请求（端口在配置之后才发）
const repo = new ConversationRepo(db, () => current?.settings.workspaceDir ?? '');
const interrupted = repo.failInterrupted();
if (interrupted.length) log(`上次未完成的会话已标为失败：${interrupted.join(', ')}`);
// 命令进程登记表是设备级（device.db）：A 账号崩溃留下的孤儿进程，切到 B 账号启动时也要清掉
const processes = new ProcessTracker(openDatabase(join(userData, 'device.db')));
// 早期版本把登记表放在访客库里：顺手清一次，之后不再写
new ProcessTracker(db).reapOrphans();
const reaped = processes.reapOrphans();
if (reaped) log(`清理了上次残留的命令进程组：${reaped} 个`);
const checkpointer = new NodeSqliteSaver(db);
// checkpoint 只留给停在审批上的会话续跑：其余的启动时清掉，空出来的页够多就整理一次把文件缩回去
// 清理只是省空间：失败（磁盘满、库被别的进程占着）不能让 agent-host 起不来——main 会不停重启它
try {
  const prunedThreads = checkpointer.pruneExcept(
    repo.list().filter((c) => c.status === 'waiting_approval').map((c) => c.id),
  );
  if (prunedThreads) log(`清理了 ${prunedThreads} 个会话用不上的 checkpoint`);
  const reclaimed = reclaimFreeSpace(db);
  if (reclaimed) log(`数据库整理完成，回收约 ${Math.round(reclaimed / 1024 / 1024)} MB`);
} catch (e) {
  log(`清理 checkpoint / 整理数据库失败：${String(e)}`);
}
const skills = new SkillStore(db, join(profileDir, 'skills'), process.env.SPARK_BUILTIN_SKILLS ?? null);

const ports = new Set<MessagePortMain>();
function broadcast(event: HostEvent): void {
  // 事件 payload 来自 LangChain（可能含类实例）：JSON 往返一次，保证可结构化克隆
  const data: unknown = JSON.parse(JSON.stringify(event));
  for (const p of ports) p.postMessage(data);
}
const listChanged = () => broadcast({ kind: 'event', type: 'conversations-changed' });
const mcpChanged = () => broadcast({ kind: 'event', type: 'mcp-changed' });
const skillsChanged = () => broadcast({ kind: 'event', type: 'skills-changed' });
const modesChanged = () => broadcast({ kind: 'event', type: 'modes-changed' });
const llmChanged = () => broadcast({ kind: 'event', type: 'llm-changed' });

const settingsSchema = z.object({
  workspaceDir: z.string(),
  defaultModel: z.string(),
  webApiUrl: z.string(),
  loginSkipped: z.boolean(),
  theme: z.enum(['system', 'light', 'dark']),
  language: z.enum(LANGUAGE_PREFERENCES),
});
const controlSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('config'),
    seq: z.number(),
    settings: settingsSchema,
    /** 本账号各 API 连接解密后的 Key（连接 id → Key） */
    modelKeys: z.record(z.string(), z.string()),
    /** 旧版设备级 Key 迁进本账号时生成的连接（见 llm/legacy-migration.ts） */
    legacyConnections: z.array(z.object({ id: z.string(), presetId: z.enum(LEGACY_PRESETS) })),
    locale: z.enum(LOCALES),
  }),
  z.object({ type: z.literal('port') }),
  z.object({ type: z.literal('trash-done'), id: z.number(), failed: z.array(z.string()) }),
]);

// 把文件移进系统废纸篓：shell.trashItem 只在 main 进程可用，请它代办（见 main/agent-host.ts）
let trashSeq = 0;
const trashWaiters = new Map<number, (failed: string[]) => void>();
function trash(paths: string[]): Promise<string[]> {
  const req: HostTrashRequest = { type: 'trash', id: ++trashSeq, paths };
  return new Promise((resolve) => {
    trashWaiters.set(req.id, resolve);
    process.parentPort.postMessage(req);
  });
}

let current: Extract<HostControlMessage, { type: 'config' }> | null = null;
const runtimeRoot = join(profileDir, 'runtime');
function config() {
  if (!current) throw new Error('agent-host 尚未收到配置');
  return { workspaceDir: current.settings.workspaceDir, runtimeRoot };
}
const keyOf = (connectionId: string): string | null => current?.modelKeys[connectionId] ?? null;
const llm = new LlmStore(db, keyOf);
const resolveModel = createModelResolver(llm, keyOf);

// 回调服务懒启动：McpStore 第一次遇到需要授权时才调 ensureCallbackServer（届时下面的 const 早已初始化）
const mcp: McpStore = new McpStore(db, OAUTH_REDIRECT_URI, () => ensureCallbackServer());
const ensureCallbackServer = createOAuthCallbackServer(
  async (code, state) => {
    const server = await mcp.completeOAuth(code, state);
    mcpChanged();
    broadcast({ kind: 'event', type: 'mcp-oauth', ok: true, serverId: server.id });
    return server.name;
  },
  (error) => {
    mcpChanged();
    broadcast({ kind: 'event', type: 'mcp-oauth', ok: false, error });
  },
);
// 重启前发起、还没回调的授权：重新监听 loopback 端口，用户在浏览器里完成授权仍然有效
if (mcp.hasPendingAuth()) {
  ensureCallbackServer().catch((e: unknown) => log(`OAuth 回调服务启动失败：${String(e)}`));
}

// Web 账号（main 在登录后经 env 注入令牌）：有就挂载生图 / 生视频 / 配音
const webApi = WebApi.fromEnv();
if (webApi) log(`已登录 Web 账号，媒体生成经 ${webApi.baseUrl}`);

const modes = new ModeStore(db);
// 工具注册表：启动时登记一次；后台任务服务在 RunService 之后才装配，经 getter 延迟取（只在运行期 create 时用到）
// 会话写过的工作区文件：删会话时据此清掉它新建的产出
const files = new ConversationFiles(db);
const registry = buildDesktopRegistry({ webApi, skills, skillsChanged, background: () => background, files });

// agent 改剪辑工程前的快照（剪辑器「撤销 agent 修改」）：RunService 写入、VideoService 读取与恢复
const videoSnapshots = new VideoSnapshots(join(profileDir, 'video-snapshots'));

const runs = new RunService({
  webApi,
  videoSnapshots,
  files,
  pending: new PendingStore(db),
  pendingChanged: (conversationId) => broadcast({ kind: 'event', type: 'pending-changed', conversationId }),
  repo,
  checkpointer,
  skills,
  mcp,
  modes,
  registry,
  processes,
  config,
  llm,
  resolveModel,
  skillsChanged,
  modesChanged,
  emit: (conversationId, event) =>
    broadcast({
      kind: 'event',
      type: 'conversation',
      conversationId,
      event: { ...event, ts: Date.now() },
    }),
  listChanged,
  log,
});

const background = new BackgroundService({
  db,
  repo,
  callTool: (serverId, name, args) => mcp.callTool(serverId, name, args),
  processes,
  emit: (conversationId, event) =>
    broadcast({ kind: 'event', type: 'conversation', conversationId, event: { ...event, ts: Date.now() } }),
  startTurn: (conversationId) => runs.runClaimed(conversationId),
  listChanged,
  log,
});
runs.setBackground(background);
// 恢复上次没结束的后台任务（命令已被 reapOrphans 清掉 → 标中断并通知；watch / wakeup 接着计时）
try {
  background.resume();
} catch (e) {
  log(`恢复后台任务失败：${String(e)}`);
}

// 剪辑器：工程读写 / 文件监听 / 导出（ffmpeg 路径由 main 经 SPARK_FFMPEG_PATH / SPARK_FFPROBE_PATH 注入）
try {
  const ff = ffmpegBinaries();
  log(`ffmpeg：${ff.ffmpeg}；ffprobe：${ff.ffprobe}`);
} catch (e) {
  log(`未找到 ffmpeg / ffprobe：${String(e)}`);
}
const thumbsDir = join(profileDir, 'video-thumbs');
const thumbnails = new ThumbnailService({
  cacheDir: thumbsDir,
  ffmpeg: () => ffmpegBinaries().ffmpeg,
  ffprobe: () => ffmpegBinaries().ffprobe,
});
const video = new VideoService({
  workspaceOf: (conversationId) => repo.require(conversationId).workspaceDir,
  emit: broadcast,
  binaries: ffmpegBinaries,
  snapshots: videoSnapshots,
  thumbnails,
  files,
});

// 存储占用与清理（设置 → 存储）；删除会话也走它，连同缓存、运行目录与它新建的产出一起清
const storage = new StorageService({
  db,
  dbFile,
  repo,
  files,
  checkpointer,
  snapshots: videoSnapshots,
  runtimeRoot,
  thumbsDir,
  runs,
  cancelBackground: (conversationId) => background.cancelByConversation(conversationId),
  forgetThumbnails: (absPath) => thumbnails.forget(absPath),
  trash,
  listChanged,
  log,
});

// 画布：打开着的画布的实时事件从 Web 后端转发给画布视图（登录了 Web 账号才有）
const canvasWatcher = webApi
  ? new CanvasWatcher(webApi, (canvasId, event) => broadcast({ kind: 'event', type: 'canvas', canvasId, event }), log)
  : null;

const handlers = createHandlers({
  storage,
  canvasWatcher,
  video,
  background,
  webApi,
  repo,
  runs,
  skills,
  mcp,
  modes,
  registry,
  config,
  llm,
  keyOf,
  llmChanged,
  listChanged,
  mcpChanged,
  skillsChanged,
  modesChanged,
});

const requestSchema = z.object({
  kind: z.literal('request'),
  id: z.number(),
  method: z.string(),
  params: z.unknown(),
});

function attach(port: MessagePortMain): void {
  ports.add(port);
  port.on('message', (e) => {
    const req = requestSchema.safeParse(e.data);
    if (!req.success) return;
    const { id, method, params } = req.data;
    const reply = (res: RpcResponse) => port.postMessage(res);
    if (!isMethod(method)) {
      reply({ kind: 'response', id, ok: false, error: `未知方法：${method}` });
      return;
    }
    dispatch(handlers, method, params).then(
      (result) => reply({ kind: 'response', id, ok: true, result: JSON.parse(JSON.stringify(result)) as unknown }),
      (err: unknown) => {
        const error = err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
        log(`${method} 失败：${error}`);
        reply({ kind: 'response', id, ok: false, error });
      },
    );
  });
  port.on('close', () => ports.delete(port));
  port.start();
}

process.parentPort.on('message', (e) => {
  const msg = controlSchema.safeParse(e.data);
  if (!msg.success) return;
  if (msg.data.type === 'config') {
    current = msg.data;
    setHostLocale(msg.data.locale);
    try {
      // 旧版的设备级 Gemini / DeepSeek Key 与模型名：本账号第一次打开时迁成连接（只跑一次）
      if (
        migrateLegacyModels(db, llm, {
          connections: msg.data.legacyConnections,
          legacyDefaultModel: msg.data.settings.defaultModel,
        })
      ) {
        log('旧版模型配置已迁成 API 连接');
        listChanged();
        modesChanged();
      }
    } catch (e) {
      log(`迁移旧版模型配置失败：${String(e)}`);
    }
    llmChanged();
    process.parentPort.postMessage({ type: 'config-applied', seq: msg.data.seq });
    return;
  }
  if (msg.data.type === 'trash-done') {
    trashWaiters.get(msg.data.id)?.(msg.data.failed);
    trashWaiters.delete(msg.data.id);
    return;
  }
  const port = e.ports[0];
  if (port) attach(port);
});

// 握手：监听已注册，通知 main 可以发配置与端口了
process.parentPort.postMessage({ type: 'ready' });
log('ready');
