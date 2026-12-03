import type { Todo } from "@/components/agent/todo-list";
import { parseAttachments } from "@/components/attachments/attachments";
import type { McpAppArtifact, McpAuthRequired } from "@/components/mcp/api";
import {
  CANVAS_CARD_TOOLS,
  parseCanvasResult,
  type CanvasCardInfo,
} from "@/features/canvas/lib/tool-result";
import {
  parseSaveModeResult,
  SAVE_MODE_TOOL,
  type SaveModeResult,
} from "@/features/modes/lib/save-mode-result";
import type { PreviewSpec } from "@/features/viewer/preview-target";
import {
  parseVideoProjectResult,
  VIDEO_PROJECT_TOOL,
  type VideoProjectCardInfo,
} from "@/features/video-editor/lib/tool-result";

import {
  BACKGROUND_TOOLS,
  parseNotification,
  parseStartedTaskId,
  type TaskNotification,
} from "./background-tasks";
import type {
  Conversation,
  ConversationMessage,
  MediaGeneration,
  MediaStatus,
  MediaType,
  MessageAttachment,
} from "@/lib/api";

export type Decision = "approve" | "reject" | "edit" | "respond";

/** 会产出媒体卡片的工具 → 卡片类型。 */
const MEDIA_TOOL_TYPES: Record<string, MediaType> = {
  generate_image: "image",
  generate_video: "video",
  generate_audio: "audio",
  clone_voice: "voice",
};

/** control_request 事件的 payload（deepagents HITL interrupt 值）。 */
export interface Approval {
  actionRequests: { name: string; args: unknown; description?: string }[];
  reviewConfigs: { actionName: string; allowedDecisions: string[] }[];
}

/**
 * 对话区按顺序渲染的一条 thread item。
 * 时间字段一律是**服务端**毫秒时间戳（历史取 Message.createdAt，实时取 socket 事件 ts），
 * 刷新后从历史重建出同样的值；进行中的步骤用「服务端开始时间 → 本地 now」计时，刷新不归零。
 * 旧数据 / 乐观事件可能缺时间，此时不展示对应时间。
 */
export type ThreadItem =
  /** attachments：随这条消息上传的附件（老消息没有，为空数组）；at = 发送时间 */
  | {
      kind: "user";
      id: string;
      text: string;
      attachments: MessageAttachment[];
      at?: number;
    }
  | { kind: "assistant"; id: string; text: string; streaming: boolean }
  /**
   * 模型思考过程（推理型模型才有）：流式累加，其后第一个其它事件到来即收口（streaming=false）。
   * sourceId = 产生这段思考的那条 AIMessage id —— 同一 id 的增量并进同一块；
   * 落库前没带 id 的旧行为空串，走「末尾那块」的合并规则。
   * startedAt = 上一个边界事件的时间（≈ 这次模型调用开始；Gemini 的思考在调用结束后才整块到达，
   * 不能拿首个增量当起点）；endedAt = 收口时间（思考之后的第一个事件，与后端落库时机一致）。
   */
  | {
      kind: "reasoning";
      id: string;
      sourceId: string;
      text: string;
      streaming: boolean;
      startedAt?: number;
      endedAt?: number;
    }
  | {
      kind: "tool";
      id: string;
      /** 后端 tool_call id（旧历史没有）：tool_start 合并、tool_end 配对都按它 */
      callId?: string;
      name: string;
      args: unknown;
      result?: string;
      done: boolean;
      /** tool_start 时间（审批续跑重发 tool_start 时更新为续跑时间，不把等审批算进执行耗时） */
      startedAt?: number;
      /** tool_end 时间；没有 tool_end、被 result 收尾的工具没有 */
      endedAt?: number;
      /**
       * task 工具（委派子 agent）的嵌套子线程：带 payload.subagent.callId === 本 chip callId 的事件
       * 用同一个 reduce 折进这里（流式正文 / 思考 / 工具 chip 与配对都照常），不碰主线程。
       */
      sub?: ThreadState;
    }
  | { kind: "plan"; id: string; todos: Todo[] }
  | { kind: "error"; id: string; text: string }
  // 生图/生视频卡片：由 generate_image/generate_video 的 tool_end 在工具 chip **之后**追加。
  // tool chip 本身保留（与 read_file 一样进工具组、参数可见），卡片只承载 generationId 锚点；
  // 卡片状态一律从 React Query（GET /conversations/:id/media）读。
  // 一次调用可批量生成（count>1）：同一次调用的 N 个生成位放进一个 item，渲染成一组网格。
  | { kind: "media"; id: string; generationIds: string[]; mediaType: MediaType }
  // 网页预览卡片：agent 调 preview_page 成功后（tool_end）在工具 chip 之后追加，可再次打开预览。
  // 只存「预览什么」——预览地址带短期令牌/会话 id，打开时现签，不进 thread 状态。
  | { kind: "preview"; id: string; spec: PreviewSpec }
  // 剪辑工程卡片（桌面端）：create_video_project 成功后在工具 chip 之后追加，「打开剪辑器」进剪辑器视图
  | { kind: "video_project"; id: string; info: VideoProjectCardInfo }
  // 画布卡片（桌面端）：create_canvas / open_canvas 成功后在工具 chip 之后追加，「打开画布」进画布视图
  | { kind: "canvas"; id: string; info: CanvasCardInfo }
  // 模式已保存卡片（桌面端）：创造模式的 save_mode 成功后在工具 chip 之后追加，「用它新建会话」
  | { kind: "mode_saved"; id: string; callId: string; info: SaveModeResult }
  // MCP App 卡片：MCP 工具结果带 UI 资源时（tool_end.mcpApp）在工具 chip 之后追加，iframe 渲染 App。
  // callId 是对应的 tool call id：App 的 ui/update-model-context 按它归档，去重也按它。
  | { kind: "mcp_app"; id: string; callId: string; app: McpAppArtifact }
  // MCP 连接器授权失效：tool_end.mcpAuthRequired → 「重新连接」卡片
  | { kind: "mcp_auth"; id: string; callId: string; auth: McpAuthRequired }
  // 后台任务卡片：watch_until / run_in_background / schedule_wakeup 成功发起后（tool_end 带 taskId）追加；
  // 状态一律从 bg-tasks query 读（bg_task_update 事件实时写入缓存），这里只存锚点
  | { kind: "bg_task"; id: string; taskId: string }
  // 后台任务结束唤醒 agent 的通知（落库为 role=user 消息，content.notification）：渲染成系统行，不是用户气泡
  | { kind: "notification"; id: string; notification: TaskNotification; at?: number }
  // ask_user 作答结果（tool_end）：对话里展示「问题 → 回答」，对齐 Claude Code 的 "User answered Claude's questions"
  | { kind: "qa"; id: string; callId: string; answers: AskUserAnswer[] }
  // 一轮结束的总耗时（墙钟：用户发送 → result/error，含排队与等审批），由 result/error 追加
  | {
      kind: "turn";
      id: string;
      startedAt: number;
      endedAt: number;
      status: "done" | "stopped" | "failed";
    };

// 要预览什么（静态页 / 本机端口）：类型定义在预览弹窗那边，这里沿用 Web 的导出名
export type { PreviewSpec };

/**
 * 归一事件：DB 历史 Message 与 socket ConversationEvent 都先转成这个形状，
 * 再喂给同一个 reduce 折叠，避免两套渲染逻辑。
 */
export interface NormalizedEvent {
  type: string; // message | token | reasoning | tool_start | tool_end | plan_update | control_request | result | error
  payload: Record<string, unknown>;
  role?: string; // 仅 DB Message 带（user/assistant/tool）；socket 事件不带
  /** 服务端时间（ms）：DB 取 createdAt，socket 取 ts；乐观事件用本地时间或不带 */
  at?: number;
}

export interface ThreadState {
  items: ThreadItem[];
  status: string;
  approval: Approval | null;
  nextId: number;
  /** 上一个边界事件（token / reasoning 增量之外的事件）的时间：下一块思考的起点 */
  lastAt: number | null;
  /** 进行中这一轮的开始时间（用户消息时间）；轮结束清空 */
  turnStartedAt: number | null;
  /** item id 前缀：主线程为空；子线程是「父 chip id + .」，保证嵌套 item id 全局唯一（详情面板按 id 找） */
  idPrefix: string;
  /** 先于对应 task chip 到达的子 agent 事件：chip 出现（tool_start）后补折进去；有上限，对不上的终将被挤掉 */
  pendingSub: NormalizedEvent[];
}

/**
 * 解析 preview_page 的工具结果（LangChain 把返回值序列化成 JSON 字符串）。
 * 只认成功形态 `{ status:'opened', path, port?, title }`：带 port 是端口预览，否则是静态页。
 * 文件不存在 / 端口没在监听等错误结果返回 null（不出卡片、不弹窗）。
 */
export function parsePreviewResult(content: unknown): PreviewSpec | null {
  try {
    const v: unknown = typeof content === "string" ? JSON.parse(content) : content;
    if (
      !v ||
      typeof v !== "object" ||
      !("status" in v) ||
      v.status !== "opened" ||
      !("path" in v) ||
      typeof v.path !== "string"
    ) {
      return null;
    }
    const title = "title" in v && typeof v.title === "string" ? v.title : v.path;
    if ("port" in v && typeof v.port === "number") {
      return { kind: "port", port: v.port, path: v.path, title };
    }
    return { kind: "file", path: v.path, title };
  } catch {
    // 非 JSON：不是成功结果
  }
  return null;
}

/** ask_user 的一条作答：auto = 倒计时到点 / 超时自动采用了建议答案。 */
export interface AskUserAnswer {
  question: string;
  selected: string[];
  auto: boolean;
}

/**
 * 解析 ask_user 的工具结果 `{answers:[{header, question?, selected, auto}]}`。
 * 旧结果（用户手动作答的 edit 路径）不带 question，按 header 去工具调用参数里找问题原文，再找不到就用 header。
 */
export function parseAskUserAnswers(content: unknown, args: unknown): AskUserAnswer[] {
  let parsed: unknown;
  try {
    parsed = typeof content === "string" ? JSON.parse(content) : content;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("answers" in parsed) || !Array.isArray(parsed.answers)) {
    return [];
  }
  const questions =
    args && typeof args === "object" && "questions" in args && Array.isArray(args.questions)
      ? args.questions
      : [];
  const textOf = (header: string): string => {
    for (const q of questions) {
      if (q && typeof q === "object" && "header" in q && q.header === header) {
        if ("question" in q && typeof q.question === "string" && q.question) return q.question;
      }
    }
    return header;
  };
  return parsed.answers.flatMap((a: unknown): AskUserAnswer[] => {
    if (!a || typeof a !== "object" || !("selected" in a) || !Array.isArray(a.selected)) return [];
    const header = "header" in a && typeof a.header === "string" ? a.header : "";
    const question =
      "question" in a && typeof a.question === "string" && a.question ? a.question : textOf(header);
    return [
      {
        question,
        selected: a.selected.filter((x: unknown): x is string => typeof x === "string"),
        auto: "auto" in a && a.auto === true,
      },
    ];
  });
}

/**
 * 同一份 payload 每次折叠都返回同一个对象：thread 在每个实时事件（含逐字 token）上都从头 reduce，
 * 若每次新建 artifact，McpAppCard 的 effect（依赖 app）就会在模型继续输出时反复拆掉重建 bridge、
 * iframe 跟着重新加载，卡片永远停在握手里（桌面端 e2e 发现；Web 同一段代码有同样的问题）。
 */
const mcpAppCache = new WeakMap<object, McpAppArtifact | null>();

/** tool_end.mcpApp（后端 McpAppArtifact）：字段不全的旧 / 脏数据不出卡片。 */
export function parseMcpApp(v: unknown): McpAppArtifact | null {
  if (!v || typeof v !== "object") return null;
  const cached = mcpAppCache.get(v);
  if (cached !== undefined) return cached;
  const parsed = parseMcpAppUncached(v);
  mcpAppCache.set(v, parsed);
  return parsed;
}

function parseMcpAppUncached(v: object): McpAppArtifact | null {
  if (
    !("serverId" in v) || typeof v.serverId !== "string" ||
    !("serverName" in v) || typeof v.serverName !== "string" ||
    !("toolName" in v) || typeof v.toolName !== "string" ||
    !("resourceUri" in v) || typeof v.resourceUri !== "string" ||
    !("toolInput" in v) || !v.toolInput || typeof v.toolInput !== "object" ||
    !("toolResult" in v) || !v.toolResult || typeof v.toolResult !== "object" ||
    !("content" in v.toolResult) || !Array.isArray(v.toolResult.content)
  ) {
    return null;
  }
  return {
    serverId: v.serverId,
    serverName: v.serverName,
    toolName: v.toolName,
    resourceUri: v.resourceUri,
    // 后端原样存的 MCP 工具入参 / CallToolResult（content 已校验为数组），交给 App 自己解释
    toolInput: v.toolInput as Record<string, unknown>,
    toolResult: v.toolResult as McpAppArtifact["toolResult"],
  };
}

function parseMcpAuth(v: unknown): McpAuthRequired | null {
  if (!v || typeof v !== "object") return null;
  if (!("serverId" in v) || typeof v.serverId !== "string") return null;
  if (!("serverName" in v) || typeof v.serverName !== "string") return null;
  return { serverId: v.serverId, serverName: v.serverName };
}

/** 工具结果可能是字符串或对象，统一转成可读文本（对象做缩进 JSON），避免渲染成 [object Object]。 */
function stringifyContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content, null, 2);
  } catch {
    return String(content);
  }
}

const EMPTY: ThreadState = {
  items: [],
  status: "idle",
  approval: null,
  nextId: 0,
  lastAt: null,
  turnStartedAt: null,
  idPrefix: "",
  pendingSub: [],
};

/** 子 agent 事件里折进嵌套子线程的类型；其余类型（如 control_request）即使带 subagent 也仍归主线程 */
const SUBAGENT_EVENT_TYPES = new Set(["token", "message", "reasoning", "tool_start", "tool_end"]);
/** 等 chip 的子 agent 事件缓冲上限（回退形态的 callId 永远对不上 chip，不能无限攒） */
const PENDING_SUB_MAX = 500;

type ToolThreadItem = Extract<ThreadItem, { kind: "tool" }>;

/** payload.subagent = { callId, name }：子 agent 内部产生的事件；callId 是主 agent 发起它的 task 调用 id */
function subagentCallId(ev: NormalizedEvent): string | null {
  const s = ev.payload?.subagent;
  if (!s || typeof s !== "object" || !("callId" in s) || typeof s.callId !== "string") return null;
  return s.callId;
}

function findChip(items: ThreadItem[], callId: string): number {
  return items.findIndex((it) => it.kind === "tool" && it.callId === callId);
}

/** 把一个子 agent 事件折进对应 task chip 的子线程；chip 还没出现就先缓冲。主线程其它状态一概不动。 */
function reduceSubagent(state: ThreadState, ev: NormalizedEvent, callId: string): ThreadState {
  const idx = findChip(state.items, callId);
  const chip = idx >= 0 ? state.items[idx] : undefined;
  if (chip?.kind !== "tool") {
    return { ...state, pendingSub: [...state.pendingSub, ev].slice(-PENDING_SUB_MAX) };
  }
  // 去掉 subagent 标记再递归：子线程里它就是普通事件（只展开一层，不会再嵌套）
  const { subagent: _subagent, ...payload } = ev.payload;
  const base: ThreadState = chip.sub ?? {
    ...EMPTY,
    status: "running",
    idPrefix: `${chip.id}.`,
    // 子 agent 的第一段思考从 task 调用开始算
    lastAt: chip.startedAt ?? null,
  };
  const items = state.items.slice();
  items[idx] = { ...chip, sub: reduce(base, { ...ev, payload }) };
  return { ...state, items };
}

/** 新 chip 出现后，把在等它的缓冲事件按原顺序补折进去 */
function drainPendingSub(state: ThreadState): ThreadState {
  if (state.pendingSub.length === 0) return state;
  const ready = state.pendingSub.filter((e) => {
    const callId = subagentCallId(e);
    return callId != null && findChip(state.items, callId) >= 0;
  });
  if (ready.length === 0) return state;
  let next: ThreadState = { ...state, pendingSub: state.pendingSub.filter((e) => !ready.includes(e)) };
  for (const e of ready) next = reduceSubagent(next, e, subagentCallId(e) ?? "");
  return next;
}

/**
 * 子线程收尾（子 agent 结束 / 本轮 result、error / 历史终态）：还在流的正文与思考收口、工具 chip 标记完成。
 */
function sealThread(state: ThreadState, at?: number): ThreadState {
  const sealed = sealReasoning(state, at);
  return {
    ...sealed,
    items: sealed.items.map((it) =>
      it.kind === "assistant" && it.streaming
        ? { ...it, streaming: false }
        : it.kind === "tool"
          ? settleTool(it, at)
          : it,
    ),
  };
}

/** 工具 chip 收尾：标记完成，有子线程的一并收尾 */
function settleTool(it: ToolThreadItem, at?: number): ToolThreadItem {
  if (it.done && !it.sub) return it;
  return { ...it, done: true, ...(it.sub ? { sub: sealThread(it.sub, at) } : {}) };
}

/**
 * 把仍在流的思考块收口（后端在思考之后的第一个事件处同样收口落库，两边语义一致）。
 * 收**全部**而不只是末尾那块：按 sourceId 归集后，正在流的思考不一定还在队尾。
 */
function sealReasoning(state: ThreadState, at?: number): ThreadState {
  if (!state.items.some((it) => it.kind === "reasoning" && it.streaming)) {
    return state;
  }
  return {
    ...state,
    items: state.items.map((it) =>
      it.kind === "reasoning" && it.streaming
        ? { ...it, streaming: false, endedAt: it.endedAt ?? at }
        : it,
    ),
  };
}

/**
 * 纯函数：把一个归一事件折叠进当前 thread 状态。
 * 顺带推进 lastAt：token / reasoning 增量不算边界（Gemini 的正文 token 先于思考到达，
 * 算进去会让思考起点变成「正文流完」）；与后端只在边界事件落库的口径一致，live 与刷新同值。
 */
export function reduce(input: ThreadState, ev: NormalizedEvent): ThreadState {
  // 跨轮历史压缩的摘要行（role=system）：只供模型历史重放，界面不渲染、也不算边界事件
  if (ev.type === "context_summary") return input;
  // 子 agent 内部事件：只进对应 task chip 的子线程，不碰主线程的 items / 流式气泡 / 计划 / 轮状态 / lastAt
  const subCallId = subagentCallId(ev);
  if (subCallId != null) {
    if (SUBAGENT_EVENT_TYPES.has(ev.type)) return reduceSubagent(input, ev, subCallId);
    // 子 agent 的计划不推送；万一来了也不能顶掉主计划
    if (ev.type === "plan_update") return input;
  }
  const reduced = reduceEvent(input, ev);
  const next = ev.type === "tool_start" ? drainPendingSub(reduced) : reduced;
  if (ev.at == null || ev.type === "token" || ev.type === "reasoning") return next;
  return { ...next, lastAt: ev.at };
}

function reduceEvent(input: ThreadState, ev: NormalizedEvent): ThreadState {
  // 思考之后的第一个其它事件即代表这段思考结束
  const state = ev.type === "reasoning" ? input : sealReasoning(input, ev.at);
  const items = state.items.slice();
  const last = items[items.length - 1];
  let nextId = state.nextId;
  const id = () => `${state.idPrefix}i${nextId++}`;

  switch (ev.type) {
    case "reasoning": {
      const text = String(ev.payload?.text ?? "");
      if (!text) return state;
      // 按源消息归集：同一条 AIMessage 的多次增量并进同一块；没带 id 的只并进末尾正在流的那块
      const sourceId = String(ev.payload?.sourceId ?? "");
      const at = sourceId
        ? items.findIndex((it) => it.kind === "reasoning" && it.sourceId === sourceId)
        : last?.kind === "reasoning" && last.streaming
          ? items.length - 1
          : -1;
      const prev = at >= 0 ? items[at] : undefined;
      if (prev?.kind === "reasoning") {
        items[at] = { ...prev, text: prev.text + text };
      } else {
        // 历史行（带 role）本身就是收口后落的整块，createdAt 即收口时间；实时增量的块留空，
        // 等后继事件收口时再填（sealReasoning）。下一行的时间会晚于收口（如文本段落库），不能用它。
        const block: ThreadItem = {
          kind: "reasoning",
          id: id(),
          sourceId,
          text,
          streaming: true,
          startedAt: state.lastAt ?? ev.at,
          endedAt: ev.role != null ? ev.at : undefined,
        };
        // Gemini 的思考只能在模型调用结束后从 updates 整块拿到，此时同一条消息的正文已在流式渲染。
        // 思考属于那段正文之前（与落库 seq 顺序一致），插到正文前面；正文保持 streaming，
        // 随后的 message 事件才能照常收口它（否则会因末尾不是流式正文而再新建一条，正文重复）。
        if (last?.kind === "assistant" && last.streaming) {
          items.splice(items.length - 1, 0, block);
        } else {
          items.push(block);
        }
      }
      return { ...state, items, nextId };
    }
    case "task_notification":
    case "message": {
      const text = String(ev.payload?.text ?? "");
      // 后台任务通知：历史里是 role=user 的消息，实时是 task_notification 事件；都开启新的一轮
      const notification =
        ev.role === "user" || ev.type === "task_notification"
          ? parseNotification(ev.payload?.notification)
          : null;
      if (notification) {
        items.push({ kind: "notification", id: id(), notification, at: ev.at });
        return { ...state, items, nextId, turnStartedAt: ev.at ?? null };
      }
      if (ev.type === "task_notification") return state;
      if (ev.role === "user") {
        // 只发附件的消息正文为空，照样成一条气泡
        const attachments = parseAttachments(ev.payload?.attachments);
        if (!text && attachments.length === 0) return state;
        items.push({ kind: "user", id: id(), text, attachments, at: ev.at });
        // 运行中插入的消息（injected）属于正在进行的这一轮：不重置这一轮的开始时间
        return { ...state, items, nextId, turnStartedAt: ev.payload?.injected ? state.turnStartedAt : (ev.at ?? null) };
      }
      if (!text) return state;
      if (last?.kind === "assistant" && last.streaming) {
        // 之前流式 token 攒出的气泡，用这条完整文本收口。后端送来的 message 文本即累积 token，
        // 二者应一致；防御性地取较长者，绝不让收口把已显示内容缩短（曾因聚合文本更短而「变少」）。
        const finalText = text.length >= last.text.length ? text : last.text;
        items[items.length - 1] = { ...last, text: finalText, streaming: false };
      } else {
        items.push({ kind: "assistant", id: id(), text, streaming: false });
      }
      return { ...state, items, nextId };
    }
    case "token": {
      const text = String(ev.payload?.text ?? "");
      if (!text) return state;
      if (last?.kind === "assistant" && last.streaming) {
        items[items.length - 1] = { ...last, text: last.text + text };
      } else {
        items.push({ kind: "assistant", id: id(), text, streaming: true });
      }
      return { ...state, items, nextId };
    }
    case "tool_start": {
      const calls =
        (ev.payload?.tool_calls as { id?: string; name: string; args: unknown }[]) ?? [];
      for (const c of calls) {
        // write_todos 由 plan_update 的「任务计划」卡呈现，且 deepagents 用 Command 更新 state、
        // 不发 tool_end，渲染成 chip 会永远卡在「调用中」，故跳过。
        if (c.name === "write_todos") continue;
        // 审批（HITL）续跑时中间件会把同一个调用改写参数后再发一次 tool_start（id 不变）：
        // 合并进已有 chip、换成最终参数，而不是再插一个永远等不到 tool_end 的 chip
        const existing = c.id
          ? items.findIndex((it) => it.kind === "tool" && it.callId === c.id)
          : -1;
        if (existing >= 0) {
          const it = items[existing];
          if (it.kind === "tool") {
            items[existing] = { ...it, args: c.args, startedAt: ev.at ?? it.startedAt };
          }
          continue;
        }
        items.push({
          kind: "tool",
          id: id(),
          callId: c.id,
          name: c.name,
          args: c.args,
          done: false,
          startedAt: ev.at,
        });
      }
      return { ...state, items, nextId };
    }
    case "tool_end": {
      const name = ev.payload?.name;
      const callId = ev.payload?.toolCallId;
      // 先按普通工具收尾：找到对应 chip 标记 done + 填结果（generate_* 也走这步——
      // chip 保留进工具组、参数可见，与 read_file 一致，推翻了早前「原位替换成 media」的决议）。
      // 有 toolCallId 按它精确配对；旧历史没有，退回「同名、最近一个未完成」。
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        const match =
          typeof callId === "string" && it.kind === "tool" && it.callId
            ? it.callId === callId
            : it.kind === "tool" && it.name === name;
        if (match && it.kind === "tool" && !it.done) {
          items[i] = {
            ...it,
            result: stringifyContent(ev.payload?.content),
            done: true,
            endedAt: ev.at,
            // task 结束 = 子 agent 已交回最终结果，其子线程里不会再有进行中的东西
            ...(it.sub ? { sub: sealThread(it.sub, ev.at) } : {}),
          };
          break;
        }
      }
      // 生图/生视频/配音/克隆音色：解析工具返回的 generationId 列表（见 parseMediaGenerationIds），
      // 在工具 chip **之后**追加一条 kind:'media' 卡片锚点（不替换 chip）。
      // 参数校验失败（invalid_params）的结果没有 generations，只留 chip，错误在 chip 详情里可见。
      const mediaType = typeof name === "string" ? (MEDIA_TOOL_TYPES[name] ?? null) : null;
      if (mediaType) {
        const generationIds = parseMediaGenerationIds(ev.payload?.content);
        // 防重复：同 generationId 的卡片只插一次。历史重放经 base 折叠出卡片后，若 live
        // tool_end 又携同一 generationId 抵达（foldLive 把 base+实时增量过同一 reducer），
        // 这里据已存在的 media item 去重，避免双卡。
        const exists = items.some(
          (it) => it.kind === "media" && it.generationIds.some((g) => generationIds.includes(g)),
        );
        if (generationIds.length > 0 && !exists) {
          items.push({ kind: "media", id: id(), generationIds, mediaType });
        }
      }
      if (name === "preview_page") {
        const spec = parsePreviewResult(ev.payload?.content);
        if (spec) items.push({ kind: "preview", id: id(), spec });
      }
      if (name === VIDEO_PROJECT_TOOL) {
        const info = parseVideoProjectResult(ev.payload?.content);
        if (info) items.push({ kind: "video_project", id: id(), info });
      }
      if (typeof name === "string" && CANVAS_CARD_TOOLS.includes(name)) {
        const info = parseCanvasResult(ev.payload?.content);
        if (info) items.push({ kind: "canvas", id: id(), info });
      }
      // 保存模式：按 tool call id 去重（历史折叠后 live 又收到同一个 tool_end 时不重复插）
      if (name === SAVE_MODE_TOOL && typeof callId === "string") {
        const info = parseSaveModeResult(ev.payload?.content);
        if (info && !items.some((it) => it.kind === "mode_saved" && it.callId === callId)) {
          items.push({ kind: "mode_saved", id: id(), callId, info });
        }
      }
      // MCP 工具：卡片锚点按 tool call id 去重（历史折叠后 live 又收到同一个 tool_end 时不重复插）
      const mcpCallId = typeof callId === "string" ? callId : "";
      const mcpApp = parseMcpApp(ev.payload?.mcpApp);
      if (mcpApp && !items.some((it) => it.kind === "mcp_app" && it.callId === mcpCallId)) {
        items.push({ kind: "mcp_app", id: id(), callId: mcpCallId, app: mcpApp });
      }
      if (name === "ask_user" && typeof callId === "string") {
        const chip = items.find((it) => it.kind === "tool" && it.callId === callId);
        const answers = parseAskUserAnswers(
          ev.payload?.content,
          chip?.kind === "tool" ? chip.args : undefined,
        );
        if (answers.length > 0 && !items.some((it) => it.kind === "qa" && it.callId === callId)) {
          items.push({ kind: "qa", id: id(), callId, answers });
        }
      }
      if (typeof name === "string" && BACKGROUND_TOOLS.includes(name)) {
        const taskId = parseStartedTaskId(ev.payload?.content);
        if (taskId && !items.some((it) => it.kind === "bg_task" && it.taskId === taskId)) {
          items.push({ kind: "bg_task", id: id(), taskId });
        }
      }
      const mcpAuth = parseMcpAuth(ev.payload?.mcpAuthRequired);
      if (mcpAuth && !items.some((it) => it.kind === "mcp_auth" && it.callId === mcpCallId)) {
        items.push({ kind: "mcp_auth", id: id(), callId: mcpCallId, auth: mcpAuth });
      }
      return { ...state, items, nextId };
    }
    case "plan_update": {
      const todos = (ev.payload?.todos as Todo[]) ?? [];
      const idx = items.findIndex((it) => it.kind === "plan");
      if (idx >= 0) items[idx] = { kind: "plan", id: items[idx].id, todos };
      else items.push({ kind: "plan", id: id(), todos });
      return { ...state, items, nextId };
    }
    case "control_request": {
      return {
        ...state,
        status: "waiting_approval",
        approval: ev.payload as unknown as Approval,
      };
    }
    case "control_resolved": {
      // 仅前端乐观事件：提交审批决策后立即清掉卡片、恢复运行态
      return { ...state, status: "running", approval: null };
    }
    case "result": {
      // 运行结束：收尾仍挂着的工具 chip（有些工具不发 tool_end，或实时事件丢失）
      const settled = items.map((it) => (it.kind === "tool" ? settleTool(it, ev.at) : it));
      const status = ev.payload?.status === "stopped" ? "stopped" : "done";
      pushTurn(settled, state.turnStartedAt, ev.at, status, id);
      return {
        ...state,
        items: settled,
        status: "done",
        approval: null,
        nextId,
        turnStartedAt: null,
      };
    }
    case "error": {
      const text = String(ev.payload?.message ?? "");
      // 主线程 chip 维持原样（由历史终态收尾）；子线程里还在流的东西随本轮失败一并收口
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === "tool" && it.sub) items[i] = { ...it, sub: sealThread(it.sub, ev.at) };
      }
      items.push({ kind: "error", id: id(), text });
      pushTurn(items, state.turnStartedAt, ev.at, "failed", id);
      return {
        ...state,
        items,
        status: "failed",
        approval: null,
        nextId,
        turnStartedAt: null,
      };
    }
    default:
      return state;
  }
}

/** 轮结束：起止时间都在才追加总耗时条（旧数据 / 无对应用户消息的错误不出）。 */
function pushTurn(
  items: ThreadItem[],
  startedAt: number | null,
  endedAt: number | undefined,
  status: "done" | "stopped" | "failed",
  id: () => string,
) {
  if (startedAt == null || endedAt == null) return;
  items.push({ kind: "turn", id: id(), startedAt, endedAt, status });
}

function messageToEvent(m: ConversationMessage): NormalizedEvent {
  // 桌面端 createdAt 是毫秒数（node:sqlite 存 INTEGER），Web 是 ISO 字符串
  const at = typeof m.createdAt === "number" ? m.createdAt : Date.parse(m.createdAt);
  return {
    type: m.type,
    payload: (m.content ?? {}) as Record<string, unknown>,
    role: m.role,
    at: Number.isNaN(at) ? undefined : at,
  };
}

/**
 * 从 GET /conversations/:id 的结果建立基底状态：按 seq 折叠所有历史 message。
 * goal 已由后端落成 seq 0 的 user message，无需再单独预置（否则会重复渲染）。
 */
export function buildBaseState(conv: Conversation): ThreadState {
  let state: ThreadState = { ...EMPTY, status: conv.status };
  for (const m of conv.messages) {
    state = reduce(state, messageToEvent(m));
  }
  // 落库的思考都是收口后的完整块（后端在思考结束时才落一行），历史里不存在「还在流」的思考（子线程里同样）
  state = sealReasoning(state);
  state = {
    ...state,
    items: state.items.map((it) =>
      it.kind === "tool" && it.sub ? { ...it, sub: sealReasoning(it.sub) } : it,
    ),
  };
  // 审批/提问面板以服务端会话状态为准：决策只经 socket 提交、不落 messages 表，历史里 control_request
  // 之后要等到本轮 result 才会被清掉——答完后 agent 续跑期间刷新，会把已答过的问题再弹一次
  // （倒计时到点还会自动重提，后端 CAS 会拒，但面板本身就不该出现）。
  if (conv.status !== "waiting_approval") {
    state = { ...state, approval: null, status: conv.status };
  }
  // 会话已终态时收尾未完成的工具 chip，避免历史也卡「调用中」。
  // waiting_approval 不收尾——send_email 此时确实在等审批。
  if (
    conv.status === "done" ||
    conv.status === "failed" ||
    conv.status === "stopped"
  ) {
    state = {
      ...state,
      items: state.items.map((it) => (it.kind === "tool" ? settleTool(it) : it)),
    };
  }
  return state;
}

/** 在基底之上折叠实时事件（订阅之后的增量）。 */
export function foldLive(
  base: ThreadState,
  events: NormalizedEvent[],
): ThreadState {
  return events.reduce(reduce, base);
}

export const emptyState = EMPTY;

/** 按 item id 找工具 chip（含 task 子线程里的嵌套 chip）：详情面板用 */
export function findToolItem(items: ThreadItem[], id: string): ToolThreadItem | undefined {
  for (const it of items) {
    if (it.kind !== "tool") continue;
    if (it.id === id) return it;
    const nested = it.sub ? findToolItem(it.sub.items, id) : undefined;
    if (nested) return nested;
  }
  return undefined;
}

/**
 * 从 generate_image / generate_video 的工具返回（LangChain 序列化的 JSON 字符串）里取 generationId 列表。
 * 两种形状：现行 `{"status":"queued","generations":[{"generationId":…,"versionId":…}],…}`；
 * 旧会话历史里的 `{"generationId":…,"versionId":…,"status":"queued"}`。解析失败 / 校验失败返回 []。
 */
export function parseMediaGenerationIds(content: unknown): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(content ?? ""));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  if ("generations" in parsed && Array.isArray(parsed.generations)) {
    return parsed.generations.flatMap((g: unknown) =>
      typeof g === "object" && g !== null && "generationId" in g && typeof g.generationId === "string"
        ? [g.generationId]
        : [],
    );
  }
  if ("generationId" in parsed && typeof parsed.generationId === "string") {
    return [parsed.generationId];
  }
  return [];
}

const MEDIA_STATUSES: readonly MediaStatus[] = ["queued", "generating", "done", "failed", "cancelled"];

function isMediaStatus(v: unknown): v is MediaStatus {
  return typeof v === "string" && (MEDIA_STATUSES as readonly string[]).includes(v);
}

/**
 * 把一条 media_update（{ generationId, versionId, status, error? }）就地写进会话媒体列表。
 * 认不出的事件 / 列表里还没有的版本（刚建的生成位，等 refetch 补齐）原样返回。
 */
export function applyMediaUpdate(list: MediaGeneration[], payload: unknown): MediaGeneration[] {
  if (typeof payload !== "object" || payload === null) return list;
  if (!("versionId" in payload) || typeof payload.versionId !== "string") return list;
  if (!("status" in payload) || !isMediaStatus(payload.status)) return list;
  const { versionId, status } = payload;
  const error = "error" in payload && typeof payload.error === "string" ? payload.error : null;
  let hit = false;
  const next = list.map((g) => ({
    ...g,
    versions: g.versions.map((v) => {
      if (v.id !== versionId) return v;
      hit = true;
      return { ...v, status, error };
    }),
  }));
  return hit ? next : list;
}
