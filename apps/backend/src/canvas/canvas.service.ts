import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { AbortRegistry } from '../agent/abort-registry';
import { CHECKPOINTER } from '../agent/checkpointer.provider';
import { BusinessException } from '../common/errors/business.exception';
import { ErrorCodes } from '../common/errors/error-code';
import { StreamService } from '../events/stream.service';
import { MediaService, readParams } from '../media/media.service';
import { mockMediaEnabled } from '../media/mock-media';
import {
  MediaUploadService,
  UPLOAD_CONTENT_TYPES,
  type UploadedAsset,
  type UploadFileInput,
} from '../media/media-upload.service';
import type { MediaInspection } from '@agent-test/agent-core/canvas/canvas-tools';
import { MediaAnalysisService } from '../media-analysis/media-analysis.service';
import { PrismaService } from '../prisma/prisma.service';
import { CANVAS_ABORTS } from './canvas.abort';
import {
  type ApplyOpResult,
  type CanvasActor,
  type CanvasEdgeDto,
  type CanvasNodeDto,
  type CanvasNodeOutput,
  type CanvasNodeType,
  type CanvasOpInput,
  type CanvasPatch,
  type CanvasSnapshot,
  type CanvasTokenCall,
  type CanvasTokenReport,
  type CanvasTokenRun,
  asApprovalMode,
  buildAgentCanvasContext,
  CANVAS_LOCK_TTL_MS,
  type CanvasRunLock,
  isCanvasBusy,
  canConnectNodeTypes,
  clampNodeLabel,
  collectGenerationInputs,
  collectVideoSources,
  GEN_NODE_MEDIA,
  isCanvasNodeType,
  isGenNodeType,
  isUploadNodeType,
  NODE_LABEL_MAX,
  nodeLabelLength,
  resolveNodeIdIn,
  UPLOAD_NODE_ASSET,
} from './canvas.types';
import { groupByModel, sumCalls } from '../agent/token-usage';

/**
 * checkpointer 的最小可用面（清空会话只需删 thread）。
 * RedisSaver 实现了 deleteThread（@langchain/langgraph-checkpoint-redis dist/index.d.ts:26），
 * 这里按最小接口约束注入项，避免整个 service 依赖其全量类型。
 */
interface ThreadDeletableCheckpointer {
  deleteThread(threadId: string): Promise<void>;
}

/** 画布"忙"状态：此时用户结构编辑被服务端拒绝（运行期只读）。 */
const BUSY_STATUSES = ['queued', 'running', 'waiting_approval'];

/** 会话行上运行锁相关的列（select 时带上，交给 runLockOf） */
const LOCK_COLUMNS = {
  runLockHolder: true,
  runLockLabel: true,
  runLockExpiresAt: true,
} as const;

/** 会话行 → 有效的运行锁；没有或已过期返回 null */
function runLockOf(s: {
  runLockHolder: string | null;
  runLockLabel: string | null;
  runLockExpiresAt: Date | null;
}): CanvasRunLock | null {
  if (!s.runLockHolder || !s.runLockExpiresAt) return null;
  if (s.runLockExpiresAt.getTime() <= Date.now()) return null;
  return {
    holderId: s.runLockHolder,
    label: s.runLockLabel,
    expiresAt: s.runLockExpiresAt.toISOString(),
  };
}

/** 内部哨兵：revision CAS 落空（并发写），触发重试。 */
class RevisionRaceError extends Error {}

/** 取 CanvasRun.trigger 里的 goal 文本（形状为 { goal: string }，见 processor.ensureRun）。 */
function readTriggerGoal(trigger: Prisma.JsonValue): string {
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) {
    return '';
  }
  const goal = trigger.goal;
  return typeof goal === 'string' ? goal : '';
}

/**
 * 派生节点的对外输出（不落表，见 CanvasNodeDto.outputs）。
 * 统一包成数组便于以后一次产多份；当前每种节点最多一份，未就绪即空数组。
 */
function deriveOutputs(
  type: CanvasNodeType,
  media?: { id: string; status: string },
): CanvasNodeOutput[] {
  switch (type) {
    // 上传节点挂的是 model=upload 的版本（传完即 done）。早年模拟上传只存了 assetPath、
    // 没有版本，拿不出可引用的 id，就当还没传文件
    case 'image_upload':
    case 'video_upload':
    // eslint-disable-next-line no-fallthrough -- 三者只差输出类型，共用下面这一段
    case 'audio_upload':
      return media?.status === 'done'
        ? [{ type: UPLOAD_NODE_ASSET[type], content: media.id }]
        : [];
    case 'image_gen':
    case 'video_gen':
    case 'audio_gen':
    // eslint-disable-next-line no-fallthrough -- 四者产出形状一致，共用下面这一段
    case 'video_concat':
      return media?.status === 'done'
        ? [
            {
              // 生成节点按 GEN_NODE_MEDIA（图 / 视频 / 音频）；拼接也出视频——漏掉它会让它对外声称
              // 自己产出图片，下游连线（video_gen 收 image 当首帧）与再一次拼接都会接错。
              type: type === 'video_concat' ? 'video' : GEN_NODE_MEDIA[type],
              content: media.id,
            },
          ]
        : [];
  }
}

/**
 * 画布业务层：会话管理 + 唯一结构写入口 applyOp（事务：物化表 + CanvasOp 日志 + revision）。
 * 服务端单一真相源；所有变更提交后经 StreamService 广播 canvas_patch（stream id = sessionId）。
 * 与现有 ConversationsService 同构但完全独立（独立表 / 独立队列 canvas-run / 独立 abort）。
 */
@Injectable()
export class CanvasService {
  private readonly logger = new Logger(CanvasService.name);
  /** 每个 sessionId 一条 applyOp 串行队列（promise 链），避免同会话并发结构写竞争。 */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stream: StreamService,
    @InjectQueue('canvas-run') private readonly queue: Queue,
    private readonly media: MediaService,
    private readonly uploads: MediaUploadService,
    private readonly analysis: MediaAnalysisService,
    @Inject(CANVAS_ABORTS) private readonly aborts: AbortRegistry,
    // 只用到 deleteThread（清空 agent 上下文）；按最小接口注入，避免依赖 RedisSaver 全量类型
    @Inject(CHECKPOINTER)
    private readonly checkpointer: ThreadDeletableCheckpointer,
  ) {}

  // ───────────────────────────────────────────────────────────────────────────
  // 会话管理（镜像 ConversationsService 的建/列/停/追加）
  // ───────────────────────────────────────────────────────────────────────────

  /** 建画布：无 goal → idle 空画布；有 goal → queued + 落首条 user 消息 + 入队跑 agent。 */
  async create(
    goal: string | undefined,
    title: string | undefined,
    tenantId: string,
    userId: string,
    model?: string,
    thinkingLevel?: string,
    approvalMode?: string,
  ): Promise<{ sessionId: string }> {
    const baseData = {
      tenantId,
      userId,
      model,
      thinkingLevel,
      approvalMode,
      ...(title?.trim() ? { title } : {}),
    };
    if (!goal?.trim()) {
      const s = await this.prisma.canvasSession.create({
        data: { ...baseData, status: 'idle' },
      });
      return { sessionId: s.id };
    }
    const s = await this.prisma.canvasSession.create({
      data: { ...baseData, status: 'queued' },
    });
    await this.prisma.canvasMessage.create({
      data: {
        sessionId: s.id,
        role: 'user',
        type: 'message',
        content: { text: goal },
        seq: 0,
      },
    });
    await this.queue.add('run', { sessionId: s.id, goal });
    return { sessionId: s.id };
  }

  /**
   * 列出当前租户的画布（cursor 分页，前端滚动加载）。
   * 多取一探测下一页：满页时 nextCursor = 本页末项 id，前端带它取下一页
   * （cursor+skip:1 跳过锚点自身）；orderBy 带 id 兜底保证同 updatedAt 时序稳定。
   */
  async list(
    tenantId: string,
    opts: { cursor?: string; limit?: number } = {},
  ): Promise<{
    items: {
      id: string;
      title: string;
      status: string;
      updatedAt: Date;
      pinnedAt: Date | null;
    }[];
    nextCursor: string | null;
  }> {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
    const rows = await this.prisma.canvasSession.findMany({
      where: { tenantId },
      // 置顶的在前（按置顶时刻倒序；MySQL 降序时 NULL 排最后），其余按最近更新；id 兜底保证顺序唯一（cursor 分页要求）
      orderBy: [{ pinnedAt: 'desc' }, { updatedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        title: true,
        status: true,
        updatedAt: true,
        pinnedAt: true,
      },
      take: limit + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });
    const items = rows.slice(0, limit);
    return {
      items,
      nextCursor: rows.length > limit ? items[items.length - 1].id : null,
    };
  }

  /**
   * 重命名 / 置顶：只改传了的字段。空白标题拒绝；归属经 assertOwner 校验。
   * 只置顶时保留原 updatedAt：列表的「最近更新」时间与排序反映的是画布内容的变化，
   * 点一下置顶不该让它显示成「just now」（Prisma 的 @updatedAt 显式给值时以给的为准）。
   */
  async update(
    id: string,
    tenantId: string,
    patch: { title?: string; pinned?: boolean; mockMedia?: boolean },
  ) {
    await this.assertOwner(id, tenantId);
    const title = patch.title?.trim();
    if (patch.title !== undefined && !title) {
      throw new BusinessException(ErrorCodes.CANVAS_TITLE_EMPTY);
    }
    // 环境禁用时不让开（关是始终允许的：开着却被禁用的画布要能关掉才能继续真实生成）
    if (patch.mockMedia && !mockMediaEnabled()) {
      throw new BusinessException(ErrorCodes.CANVAS_MOCK_DISABLED);
    }
    const keepUpdatedAt =
      title === undefined
        ? await this.prisma.canvasSession.findUnique({
            where: { id },
            select: { updatedAt: true },
          })
        : null;
    return this.prisma.canvasSession.update({
      where: { id },
      data: {
        ...(title !== undefined && { title }),
        ...(patch.pinned !== undefined && {
          pinnedAt: patch.pinned ? new Date() : null,
        }),
        ...(patch.mockMedia !== undefined && { mockMedia: patch.mockMedia }),
        ...(keepUpdatedAt && { updatedAt: keepUpdatedAt.updatedAt }),
      },
      select: { id: true, title: true, pinnedAt: true, mockMedia: true },
    });
  }

  /** 画布完整快照（REST）：先校验租户归属，再构建。 */
  /**
   * 用户手动触发某个 video_concat 节点的拼接（卡片上的 Merge）。
   *
   * 与 agent 的 merge_video_node 是同一件事的两个入口：素材同样按入边顺序取
   * （collectVideoSources，与卡片预览顺序同源），同样落一个 MediaVersion 并回填
   * generationId，之后的状态流转/资产/下游引用与生成节点没有区别。
   */
  async mergeVideoNode(
    id: string,
    tenantId: string,
    userId: string,
    nodeId: string,
  ): Promise<{ generationId: string }> {
    await this.assertOwner(id, tenantId);
    const snap = await this.buildSnapshot(id);
    const node = snap.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NODE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    if (node.type !== 'video_concat') {
      throw new BusinessException(
        ErrorCodes.CANVAS_EDGE_INVALID,
        HttpStatus.BAD_REQUEST,
      );
    }
    const { sources, missingSources } = collectVideoSources(
      snap.nodes,
      snap.edges,
      nodeId,
    );
    // 连着的视频既没产物、也没在生成：先生成它（还在生成的可以，worker 等齐了再拼）
    if (missingSources.length > 0) {
      throw new BusinessException(ErrorCodes.CANVAS_UPSTREAM_NOT_READY);
    }
    // 少于两段没什么可拼的；media 层也会再拦一次（那是权威校验）
    if (sources.length < 2) {
      throw new BusinessException(
        ErrorCodes.MEDIA_REF_INVALID,
        HttpStatus.BAD_REQUEST,
      );
    }
    const { generationId } = await this.media.createConcat(id, userId, sources);
    await this.applyOp(id, 'user', {
      op: 'update_node',
      nodeId,
      mediaGenerationId: generationId,
    });
    return { generationId };
  }

  /**
   * 用户手动触发某个 image_gen / video_gen 节点的生成（卡片上的 Generate）。
   *
   * 与 agent 的 generate_media_node 是同一件事的两个入口：素材同样全部取自入边
   * （collectGenerationInputs），模型同样取节点上选定的那份（没选就回落默认模型），
   * 同样落一个新的 MediaGeneration 并回填 generationId——之后的状态流转/资产/下游引用一模一样。
   */
  async generateMediaNode(
    id: string,
    tenantId: string,
    userId: string,
    nodeId: string,
  ): Promise<{ generationId: string }> {
    await this.assertOwner(id, tenantId);
    const snap = await this.buildSnapshot(id);
    const node = snap.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NODE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    if (!isGenNodeType(node.type)) {
      throw new BusinessException(
        ErrorCodes.CANVAS_EDGE_INVALID,
        HttpStatus.BAD_REQUEST,
      );
    }
    // 提示词是节点自己的字段（入边只提供参考素材）；音频节点的提示词就是要念 / 要生成的内容
    const prompt = node.prompt?.trim() ?? '';
    if (!prompt) {
      throw new BusinessException(
        ErrorCodes.CANVAS_PROMPT_REQUIRED,
        HttpStatus.BAD_REQUEST,
      );
    }
    const inputs = collectGenerationInputs(snap.nodes, snap.edges, nodeId);
    // 上游既没产物、也没在生成：不能少带一路参考就开跑，先生成上游（在生成的会被等待）
    if (inputs.missingInputs.length > 0) {
      throw new BusinessException(ErrorCodes.CANVAS_UPSTREAM_NOT_READY);
    }
    const { generationId } = await this.media.createGeneration(
      id,
      userId,
      GEN_NODE_MEDIA[node.type],
      prompt,
      inputs.referenceVersionIds.length
        ? inputs.referenceVersionIds
        : undefined,
      {
        channel: node.mediaChannel ?? undefined,
        model: node.mediaModel ?? undefined,
        params: node.mediaParams ?? undefined,
      },
    );
    await this.applyOp(id, 'user', {
      op: 'update_node',
      nodeId,
      mediaGenerationId: generationId,
    });
    return { generationId };
  }

  /**
   * 给上传节点传文件（卡片上的选择 / 拖入）：流式中转到 GCS，落一个 done 的上传版本并挂到节点上，
   * 之后与生成节点一样经 mediaGenerationId 出 outputs、被下游当参考素材引用。重传 = 换一个新版本。
   *
   * 中转前先拦下注定失败的请求（节点不存在 / 不是上传节点 / 文件类型对不上 / 运行期只读），
   * 免得把文件传完了才发现挂不上。
   */
  async uploadNodeFile(
    id: string,
    tenantId: string,
    userId: string,
    nodeId: string,
    file: UploadFileInput,
  ): Promise<{ generationId: string; versionId: string }> {
    const session = await this.assertOwner(id, tenantId);
    if (isCanvasBusy({ status: session.status, runLock: runLockOf(session) })) {
      throw new BusinessException(ErrorCodes.CANVAS_BUSY);
    }
    const node = await this.prisma.canvasNode.findFirst({
      where: { id: nodeId, sessionId: id },
      select: { type: true, label: true },
    });
    if (!node) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NODE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    if (!isUploadNodeType(node.type)) {
      throw new BusinessException(ErrorCodes.CANVAS_UPLOAD_TYPE_MISMATCH);
    }
    // 白名单外的类型交给 store 报 MEDIA_UPLOAD_UNSUPPORTED；这里只管「是白名单里的，但放错了节点」
    const assetType = UPLOAD_CONTENT_TYPES[file.contentType];
    if (assetType && assetType !== UPLOAD_NODE_ASSET[node.type]) {
      throw new BusinessException(ErrorCodes.CANVAS_UPLOAD_TYPE_MISMATCH);
    }
    const asset = await this.uploads.store({
      ...file,
      conversationId: id,
      userId,
      status: 'done',
    });
    await this.applyOp(id, 'user', {
      op: 'update_node',
      nodeId,
      mediaGenerationId: asset.generationId,
      // 没起过名的卡片用文件名当标题，一眼认得出传的是哪个
      // （文件名最长 255，标题上限 191：截断，免得传完文件反被标题校验拒掉、留下没人引用的资产）
      ...(node.label?.trim() ? {} : { label: clampNodeLabel(asset.filename) }),
    });
    return { generationId: asset.generationId, versionId: asset.versionId };
  }

  /**
   * 对话输入框里的附件上传：落 staged 资产，随下一条消息的 attachmentVersionIds 发出才转正
   * （同 Spark 会话，见 MediaUploadService）。资产按 sessionId 记账，与画布生成同一口径。
   */
  async uploadAttachment(
    id: string,
    tenantId: string,
    userId: string,
    file: UploadFileInput,
  ): Promise<UploadedAsset> {
    await this.assertOwner(id, tenantId);
    return this.uploads.store({
      ...file,
      conversationId: id,
      userId,
      status: 'staged',
    });
  }

  async snapshot(id: string, tenantId: string): Promise<CanvasSnapshot> {
    await this.assertOwner(id, tenantId);
    return this.buildSnapshot(id);
  }

  /**
   * 暂停画布上还没提交给 aigc 的生成（已提交的云端停不下来，计入 skipped）。
   * 不传 nodeId = 整张画布；传了 = 该节点及其全部下游——下游在等它，一起停才不会干等到超时。
   */
  async pauseMedia(
    id: string,
    tenantId: string,
    nodeId?: string,
  ): Promise<{ paused: number; skipped: number }> {
    return this.media.pauseVersions(
      id,
      await this.mediaScope(id, tenantId, nodeId),
    );
  }

  /** 继续已暂停的生成；范围规则同 pauseMedia（单节点 = 它和它的下游一起继续）。 */
  async resumeMedia(
    id: string,
    tenantId: string,
    nodeId?: string,
  ): Promise<{ resumed: number }> {
    return this.media.resumeVersions(
      id,
      await this.mediaScope(id, tenantId, nodeId),
    );
  }

  /** 暂停 / 继续的作用范围：节点 + 全部下游各自的当前版本；不传 nodeId 返回 undefined（= 整个会话）。 */
  private async mediaScope(
    id: string,
    tenantId: string,
    nodeId?: string,
  ): Promise<string[] | undefined> {
    const snap = await this.snapshot(id, tenantId);
    if (!nodeId) return undefined;
    if (!snap.nodes.some((n) => n.id === nodeId)) {
      throw new BusinessException(ErrorCodes.CANVAS_NODE_NOT_FOUND);
    }
    const scope = new Set([nodeId]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of snap.edges) {
        if (scope.has(e.source) && !scope.has(e.target)) {
          scope.add(e.target);
          grew = true;
        }
      }
    }
    return snap.nodes
      .filter((n) => scope.has(n.id) && n.mediaVersionId)
      .map((n) => n.mediaVersionId as string);
  }

  /**
   * 给 agent 工具用的快照（免租户校验）：sessionId 来自可信 worker 上下文（不经模型），无越权风险。
   */
  async agentSnapshot(sessionId: string): Promise<CanvasSnapshot> {
    return this.buildSnapshot(sessionId);
  }

  /**
   * 每轮注入模型提示词的「实时画布状态 + 放置安全区」文本（替代 agent 反复调用 get_canvas）。
   * 安全区 = 现有全部节点的**右侧或下方**：把新节点放进去即不与现有节点重叠。
   * 节点尺寸按卡片实际大小取保守值（W×H），留 GAP 间距。
   */
  async agentCanvasContext(sessionId: string): Promise<string> {
    // 写法与 desktop 本机 agent 共用（@agent-test/canvas-schema），两边模型读到的是同一种格式
    return buildAgentCanvasContext(await this.buildSnapshot(sessionId));
  }

  /**
   * 设置 / 清空「加入对话」的节点圈选。
   *
   * 存在会话上而不是随单条消息传：这是一份**持续生效的关注范围**（像给对话别上几张卡），
   * 用户不主动取消就一直生效，注入中间件每次调用都按它裁剪。传空数组 = 恢复关注整块画布。
   * 传进来的 id 先与实际节点求交，避免存下已删除的节点。
   */
  async setFocus(id: string, tenantId: string, nodeIds: string[]) {
    await this.assertOwner(id, tenantId);
    const existing = await this.prisma.canvasNode.findMany({
      where: { sessionId: id, id: { in: nodeIds } },
      select: { id: true },
    });
    const valid = existing.map((n) => n.id);
    await this.prisma.canvasSession.update({
      where: { id },
      data: { focusNodeIds: valid },
    });
    return { focusNodeIds: valid };
  }

  /**
   * 节点产物的理解结果（inspect_node_media）：只认这块画布上某个节点挂着的版本——
   * 版本 id 来自快照，但 desktop / MCP 经接口传进来，不能信任，按「这块画布的节点引用了它」核对。
   * 没分析过的现投分析（刚失败过的不重投，免得每调一次白等一轮），再等最多 INSPECT_WAIT_MS（或调用被取消）；
   * 等不到的回 pending，让 agent 稍后再查（要短于主站反代的 30 秒超时，desktop / MCP 都经它过来）。
   */
  async inspectMedia(
    sessionId: string,
    versionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<MediaInspection[]> {
    const wanted = [...new Set(versionIds)];
    if (wanted.length === 0) return [];
    const versions = await this.prisma.mediaVersion.findMany({
      where: { id: { in: wanted } },
      select: { id: true, generationId: true },
    });
    // 只查这几个版本所属生成在本画布上的节点（大画布上别把所有节点都拉一遍）
    const nodes =
      versions.length > 0
        ? await this.prisma.canvasNode.findMany({
            where: {
              sessionId,
              mediaGenerationId: {
                in: [...new Set(versions.map((v) => v.generationId))],
              },
            },
            select: { mediaGenerationId: true },
          })
        : [];
    const generationIds = new Set(nodes.map((n) => n.mediaGenerationId));
    const valid = versions
      .filter((v) => generationIds.has(v.generationId))
      .map((v) => v.id);
    const rows = await this.analysis.analyzeAndWait(
      valid,
      INSPECT_WAIT_MS,
      signal,
    );
    const byId = new Map(rows.map((r) => [r.versionId, r]));
    return wanted.map((versionId): MediaInspection => {
      const row = byId.get(versionId);
      if (!row) {
        return {
          versionId,
          status: valid.includes(versionId) ? 'pending' : 'not_found',
          summary: null,
          detail: null,
          error: null,
        };
      }
      return {
        versionId,
        status: inspectionStatus(row.status),
        summary: row.summary,
        detail: row.detail,
        error: row.error,
      };
    });
  }

  /**
   * 把模型给的节点 id 解析成完整 id。注入给模型的是短 id（后 6 位，见 shortNodeId），
   * 但模型也可能回传 add_node 返回值里的完整 id —— 两种都要吃。
   * 完整 id 走精确匹配；否则按后缀匹配，匹配不到或有歧义返回 null，由调用方报错给模型。
   */
  async resolveNodeId(sessionId: string, id: string): Promise<string | null> {
    const nodes = await this.prisma.canvasNode.findMany({
      where: { sessionId },
      select: { id: true },
    });
    return resolveNodeIdIn(
      nodes.map((n) => n.id),
      id,
    );
  }

  /** 构建快照：session + 节点 + 边；生成节点按 mediaGenerationId JOIN 最新 MediaVersion。 */
  private async buildSnapshot(id: string): Promise<CanvasSnapshot> {
    const session = await this.prisma.canvasSession.findUnique({
      where: { id },
      include: {
        nodes: { orderBy: { createdAt: 'asc' } },
        // 入边顺序 = position（同一终点内有效）：拼接顺序、参考素材编号都按它
        edges: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!session) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }

    // 已下线类型的历史节点（取消 text 节点前建的那批，未做数据迁移）连同相关连线一并滤掉：
    // 库里的行原样保留，但不再出现在快照里——老画布照常打开，前端也不必为未知类型写分支。
    const nodes = session.nodes.filter((n) => isCanvasNodeType(n.type));
    const liveIds = new Set(nodes.map((n) => n.id));
    const edges = session.edges.filter(
      (e) => liveIds.has(e.source) && liveIds.has(e.target),
    );

    const latestByGen = await this.resolveMedia(
      nodes.map((n) => n.mediaGenerationId).filter((g): g is string => !!g),
    );

    // 会话累计 token：run 级持久化列的聚合（明细在 CanvasTokenUsage，快照只回总量）
    const tokenAgg = await this.prisma.canvasRun.aggregate({
      where: { sessionId: id },
      _sum: { totalTokens: true },
    });

    return {
      id: session.id,
      title: session.title,
      status: session.status,
      model: session.model,
      thinkingLevel: session.thinkingLevel,
      approvalMode: asApprovalMode(session.approvalMode),
      mockMedia: session.mockMedia,
      mockMediaAvailable: mockMediaEnabled(),
      revision: session.revision,
      totalTokens: tokenAgg._sum.totalTokens ?? 0,
      // 圈定的节点里可能有已被删掉的，过滤掉再回给前端，免得画布上标不出来又清不掉
      focusNodeIds: readFocusIds(session.focusNodeIds).filter((fid) =>
        nodes.some((n) => n.id === fid),
      ),
      runLock: runLockOf(session),
      nodes: nodes.map((n) =>
        this.toNodeDto(n, latestByGen.get(n.mediaGenerationId ?? '')),
      ),
      edges: edges.map((e) => this.toEdgeDto(e)),
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 运行锁（desktop 本机 agent 改画布期间，见 @agent-test/canvas-schema lock.ts）
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 申请 / 续期运行锁：没人持锁、锁已过期、或就是自己持锁时成功（到期时刻顺延 ttlMs，缺省 CANVAS_LOCK_TTL_MS）。
   * 服务端画布 agent 在跑、或别的 desktop 持着未过期的锁 → CANVAS_BUSY。
   * 一条带条件的 UPDATE 完成判断与写入，并发申请只有一个能成功。
   */
  async acquireRunLock(
    id: string,
    tenantId: string,
    holderId: string,
    label: string | null,
    ttlMs: number = CANVAS_LOCK_TTL_MS,
  ): Promise<CanvasRunLock> {
    await this.assertOwner(id, tenantId);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);
    const r = await this.prisma.canvasSession.updateMany({
      where: {
        id,
        tenantId,
        status: { notIn: BUSY_STATUSES },
        OR: [
          { runLockHolder: null },
          { runLockHolder: holderId },
          { runLockExpiresAt: null },
          { runLockExpiresAt: { lte: now } },
        ],
      },
      data: {
        runLockHolder: holderId,
        runLockLabel: label?.slice(0, 200) ?? null,
        runLockExpiresAt: expiresAt,
      },
    });
    if (r.count === 0) throw new BusinessException(ErrorCodes.CANVAS_BUSY);
    const lock: CanvasRunLock = {
      holderId,
      label: label?.slice(0, 200) ?? null,
      expiresAt: expiresAt.toISOString(),
    };
    // 续期也推：其它端按 expiresAt 判断锁是否还有效，不推会在第一次到期时误以为锁没了
    await this.stream.publish(id, {
      type: 'canvas_lock',
      payload: { runLock: lock },
    });
    return lock;
  }

  /** 只确认画布属于这个租户（不存在 / 不属于 → CANVAS_NOT_FOUND）；不构建快照，给只需鉴权的接口用 */
  async assertAccess(id: string, tenantId: string): Promise<void> {
    await this.assertOwner(id, tenantId);
  }

  /** 释放运行锁（只放自己持有的；已被别人接手或已过期则什么都不做） */
  async releaseRunLock(
    id: string,
    tenantId: string,
    holderId: string,
  ): Promise<{ released: boolean }> {
    await this.assertOwner(id, tenantId);
    const r = await this.prisma.canvasSession.updateMany({
      where: { id, tenantId, runLockHolder: holderId },
      data: { runLockHolder: null, runLockLabel: null, runLockExpiresAt: null },
    });
    if (r.count > 0) {
      await this.stream.publish(id, {
        type: 'canvas_lock',
        payload: { runLock: null },
      });
    }
    return { released: r.count > 0 };
  }

  /**
   * desktop agent 的每次写入前确认锁还在自己手里且未过期（过期后可能已被别人拿走）。
   * 不在 → CANVAS_BUSY，desktop 侧据此重新申请或把错误回给模型。
   */
  async assertRunLockHolder(
    id: string,
    tenantId: string,
    holderId: string,
  ): Promise<void> {
    const s = await this.assertOwner(id, tenantId);
    if (runLockOf(s)?.holderId !== holderId) {
      throw new BusinessException(ErrorCodes.CANVAS_BUSY);
    }
  }

  /**
   * 清空会话记录与 agent 上下文（DELETE /canvas/:id/messages）。
   *
   * 清什么：CanvasMessage（对话历史，也是 worker loadHistory 的重放源）+ checkpointer 里
   * 该 thread 的 LangGraph 状态（中断/续跑上下文）。清完 agent 下一轮从零上下文起跑。
   * 不清什么：节点/连线（用户的画布成果）、CanvasRun / CanvasTokenUsage（token 消耗审计，
   * 花掉的 token 是真花了，会话框仍显示历史累计）。
   * 运行期拒绝（CANVAS_BUSY）：正在跑的 run 还会继续写消息，清空会留下半截历史。
   */
  async clearMessages(
    id: string,
    tenantId: string,
  ): Promise<{ cleared: true }> {
    const session = await this.prisma.canvasSession.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true, ...LOCK_COLUMNS },
    });
    if (!session) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    // desktop 本机 agent 持锁期间服务端 agent 不能开跑（反之 desktop 拿不到锁，见 acquireRunLock）
    if (
      !['idle', 'done', 'failed', 'stopped'].includes(session.status) ||
      runLockOf(session)
    ) {
      throw new BusinessException(ErrorCodes.CANVAS_BUSY);
    }

    await this.prisma.canvasMessage.deleteMany({ where: { sessionId: id } });
    // agent 上下文：RedisSaver.deleteThread（thread_id = sessionId，见 canvas.processor）。
    // 失败只告警——DB 历史已清即达成"无上下文"主目标（checkpointer 残留会被下轮覆盖）。
    try {
      await this.checkpointer.deleteThread(id);
    } catch (e) {
      this.logger.warn(
        `清空 checkpointer thread 失败 session=${id}: ${String(e)}`,
      );
    }
    await this.prisma.canvasSession.update({
      where: { id },
      data: { status: 'idle' },
    });
    // 广播：多端/同页其他订阅者据此清空本地对话投影
    await this.stream.publish(id, { type: 'messages_cleared', payload: {} });
    return { cleared: true };
  }

  /**
   * 手动清空当前任务计划：追加一条空 plan_update（todos: []）作为「计划已作废」标记。
   *
   * 之后这份计划就不再影响 agent——buildActivePlan 见到空列表即不注入系统提示，
   * loadHistory 也会跳过该标记之前的 write_todos 工具消息（两处均在 canvas.processor）。
   * 用追加而非删除：历史消息是回放源，删掉会让已发生的对话出现空洞。
   */
  async clearPlan(id: string, tenantId: string): Promise<{ cleared: true }> {
    await this.assertOwner(id, tenantId);
    const seq = await this.prisma.canvasMessage.count({
      where: { sessionId: id },
    });
    await this.prisma.canvasMessage.create({
      data: {
        sessionId: id,
        role: 'assistant',
        type: 'plan_update',
        content: { todos: [] },
        seq,
      },
    });
    // 广播：多端/同页其他订阅者据此隐藏计划面板
    await this.stream.publish(id, {
      type: 'plan_update',
      payload: { todos: [] },
    });
    return { cleared: true };
  }

  /** 画布 agent 对话消息（历史回放源，按 seq）。 */
  async findMessages(id: string, tenantId: string) {
    await this.assertOwner(id, tenantId);
    return this.prisma.canvasMessage.findMany({
      where: { sessionId: id },
      orderBy: { seq: 'asc' },
    });
  }

  /**
   * token 用量报表（GET /canvas/:id/token-usage）：会话总计 + 按模型 + 按轮（含每次调用明细）。
   *
   * 数据源是 CanvasTokenUsage 明细行（每次模型调用一行），run 元信息（状态/目标/起止）来自
   * CanvasRun。三层合计都由同一批明细行现算，口径必然自洽（不依赖 run 上的累加列）。
   * 缓存命中率交给前端算（cacheRead / input），后端只给原始量。
   */
  async tokenReport(id: string, tenantId: string): Promise<CanvasTokenReport> {
    await this.assertOwner(id, tenantId);
    const [runs, rows] = await Promise.all([
      this.prisma.canvasRun.findMany({
        where: { sessionId: id },
        orderBy: { startedAt: 'desc' },
        select: {
          id: true,
          model: true,
          status: true,
          trigger: true,
          startedAt: true,
          endedAt: true,
        },
      }),
      this.prisma.canvasTokenUsage.findMany({
        where: { sessionId: id },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const calls: CanvasTokenCall[] = rows.map((r) => ({
      id: r.id,
      model: r.model,
      input: r.inputTokens,
      output: r.outputTokens,
      total: r.totalTokens,
      cacheRead: r.cacheReadTokens,
      cacheCreation: r.cacheCreationTokens,
      at: r.createdAt.toISOString(),
    }));
    const callsByRun = new Map<string, CanvasTokenCall[]>();
    rows.forEach((r, i) => {
      const list = callsByRun.get(r.runId);
      if (list) list.push(calls[i]);
      else callsByRun.set(r.runId, [calls[i]]);
    });

    return {
      totals: sumCalls(calls),
      byModel: groupByModel(calls),
      runs: runs.map((run): CanvasTokenRun => {
        const runCalls = callsByRun.get(run.id) ?? [];
        return {
          runId: run.id,
          requestedModel: run.model,
          status: run.status,
          goal: readTriggerGoal(run.trigger),
          startedAt: run.startedAt.toISOString(),
          endedAt: run.endedAt?.toISOString() ?? null,
          totals: sumCalls(runCalls),
          byModel: groupByModel(runCalls),
          calls: runCalls,
        };
      }),
    };
  }

  /**
   * 追加用户消息并续跑（多轮，同 thread_id）。仅空闲态允许，否则 CANVAS_BUSY。
   * attachmentVersionIds：随消息发出的上传附件，校验通过后转正（staged → done）并存进消息 content，
   * 重放时拼成「[附件]」清单给模型（同 Spark 会话）；带附件时正文可为空。
   */
  async appendMessage(
    id: string,
    content: string | undefined,
    tenantId: string,
    userId: string,
    model?: string,
    thinkingLevel?: string,
    approvalMode?: string,
    attachmentVersionIds: string[] = [],
  ): Promise<{ sessionId: string }> {
    if (!content?.trim() && attachmentVersionIds.length === 0) {
      throw new BusinessException(ErrorCodes.CANVAS_GOAL_EMPTY);
    }
    const session = await this.prisma.canvasSession.findFirst({
      where: { id, tenantId },
      select: { id: true, status: true, ...LOCK_COLUMNS },
    });
    if (!session) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    // desktop 本机 agent 持锁期间服务端 agent 不能开跑（反之 desktop 拿不到锁，见 acquireRunLock）
    if (
      !['idle', 'done', 'failed', 'stopped'].includes(session.status) ||
      runLockOf(session)
    ) {
      throw new BusinessException(ErrorCodes.CANVAS_BUSY);
    }

    // 附件先转正：不合法（非本画布 / 已发过 / 不存在）整条消息拒绝，会话状态不动
    const attachments = await this.media.commitAttachments(
      id,
      userId,
      attachmentVersionIds,
    );
    // 附件理解：发送即投分析任务（并发），worker 开跑前等结果再注入给 agent（见 CanvasProcessor）。
    // 投递失败不拦发送：附件已转正，agent 照样能用它们，只是没有理解结果（开跑时标「分析中」）
    await this.analysis
      .enqueue(attachments.map((a) => a.versionId))
      .catch((e: unknown) =>
        this.logger.warn(`附件理解投递失败 session=${id}: ${String(e)}`),
      );
    // 只发附件：本轮目标（token 报表里的 goal）回退成文件名
    const goal = content?.trim()
      ? content
      : attachments.map((a) => a.filename).join(', ');

    await this.prisma.canvasSession.update({
      where: { id },
      data: {
        status: 'queued',
        ...(model ? { model } : {}),
        // 显式传了才覆盖：不传保留会话既有档位
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(approvalMode ? { approvalMode } : {}),
      },
    });
    const seq = await this.prisma.canvasMessage.count({
      where: { sessionId: id },
    });
    await this.prisma.canvasMessage.create({
      data: {
        sessionId: id,
        role: 'user',
        type: 'message',
        content: {
          text: content ?? '',
          // 展开成对象字面量：interface 没有隐式索引签名，直接塞不进 Prisma 的 Json 入参类型
          ...(attachments.length > 0
            ? { attachments: attachments.map((a) => ({ ...a })) }
            : {}),
        },
        seq,
      },
    });
    await this.queue.add('run', { sessionId: id, goal });
    return { sessionId: id };
  }

  /**
   * 主动停止当前运行（镜像 ConversationsService.stop 的竞态规则）：
   * abort() 返回 true ⇒ worker 收尾 result；false 且 CAS 命中 ⇒ 这里补发。
   */
  async stop(id: string, tenantId: string): Promise<{ stopped: boolean }> {
    await this.assertOwner(id, tenantId);
    const aborted = this.aborts.abort(id);
    // 会话级取消画布触发的媒体生成（media 以 sessionId 作 conversationId 记账）
    await this.media.cancelByConversation(id);

    const cas = await this.prisma.canvasSession.updateMany({
      where: { id, status: { in: BUSY_STATUSES } },
      data: { status: 'stopped' },
    });

    if (!aborted && cas.count > 0) {
      const seq = await this.prisma.canvasMessage.count({
        where: { sessionId: id },
      });
      const payload = { status: 'stopped' };
      await this.stream.publish(id, { type: 'result', payload });
      await this.prisma.canvasMessage.create({
        data: {
          sessionId: id,
          role: 'assistant',
          type: 'result',
          content: payload,
          seq,
        },
      });
    }
    return { stopped: aborted || cas.count > 0 };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 唯一结构写入口
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * 应用一次结构变更（agent 工具与用户 REST 编辑的唯一入口）。
   * - 运行期（session busy）拒绝 actor=user 的结构变更（CANVAS_BUSY）；agent 不受限（它就是运行者）。
   * - 用户带 baseRevision：与当前 revision 不符 → CANVAS_CONFLICT（客户端已过期）。
   * - 事务内：改物化表 + node.version++（改 data 时）+ 追加 CanvasOp(seq) + revision CAS 自增。
   * - CAS 落空（并发 agent 工具）→ 有界重试。提交后广播 canvas_patch。
   */
  async applyOp(
    sessionId: string,
    actor: CanvasActor,
    op: CanvasOpInput,
    baseRevision?: number,
  ): Promise<ApplyOpResult> {
    assertNodeFields(op);
    // 同会话进程内串行化：agent 一个回合可能并发触发多个结构工具（LangGraph 并行执行
    // tool_calls），并发写会撞 revision/CanvasOp 唯一键。单 worker 下串行即根除竞争；
    // 跨 worker 仍靠事务内 revision CAS + 唯一键 + 重试兜底。
    const result = await this.serialize(sessionId, () =>
      this.applyOpWithRetry(sessionId, actor, op, baseRevision),
    );
    await this.stream.publish(sessionId, {
      type: 'canvas_patch',
      payload: result.patch,
    });
    return result;
  }

  private async applyOpWithRetry(
    sessionId: string,
    actor: CanvasActor,
    op: CanvasOpInput,
    baseRevision?: number,
  ): Promise<ApplyOpResult> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.applyOpOnce(sessionId, actor, op, baseRevision);
      } catch (e) {
        // revision CAS 落空 或 CanvasOp 唯一键冲突（P2002）= 并发写竞争 → 重试
        const racy =
          e instanceof RevisionRaceError ||
          (e instanceof Prisma.PrismaClientKnownRequestError &&
            e.code === 'P2002');
        if (racy && attempt < 4) {
          this.logger.warn(`applyOp 竞争重试 session=${sessionId}`);
          continue;
        }
        throw e;
      }
    }
    throw new RevisionRaceError();
  }

  /** 按 key（sessionId）串行执行：把任务挂到该 key 的 promise 链尾，天然一个接一个跑。 */
  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    // 链尾吞掉结果与异常，仅用于排队；下一个任务无论前一个成败都接着跑
    this.chains.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async applyOpOnce(
    sessionId: string,
    actor: CanvasActor,
    op: CanvasOpInput,
    baseRevision?: number,
  ): Promise<ApplyOpResult> {
    return this.prisma.$transaction(async (tx) => {
      const session = await tx.canvasSession.findUnique({
        where: { id: sessionId },
        select: { id: true, status: true, revision: true, ...LOCK_COLUMNS },
      });
      if (!session) {
        throw new BusinessException(
          ErrorCodes.CANVAS_NOT_FOUND,
          HttpStatus.NOT_FOUND,
        );
      }
      // 运行期只读：agent 是唯一写者，用户结构变更被拒
      // desktop 本机 agent 持锁期间同样只读（它的写入以 agent 身份进来，见 canvas-agent 接口）
      if (
        actor === 'user' &&
        isCanvasBusy({ status: session.status, runLock: runLockOf(session) })
      ) {
        throw new BusinessException(ErrorCodes.CANVAS_BUSY);
      }
      // 乐观并发：用户带 baseRevision 且落后 → 冲突
      if (
        actor === 'user' &&
        baseRevision !== undefined &&
        baseRevision !== session.revision
      ) {
        throw new BusinessException(
          ErrorCodes.CANVAS_CONFLICT,
          HttpStatus.CONFLICT,
        );
      }

      const nextRevision = session.revision + 1;

      // revision CAS 先行（串行化点）：where 带旧 revision，并发写里只有一个能命中；
      // 落空说明被抢先 → 抛竞争哨兵，在写物化表/op 之前就回滚重试（避免 CanvasOp 唯一键冲突）。
      const bumped = await tx.canvasSession.updateMany({
        where: { id: sessionId, revision: session.revision },
        data: { revision: nextRevision },
      });
      if (bumped.count === 0) throw new RevisionRaceError();

      const patch = await this.applyOpToTables(tx, sessionId, op, nextRevision);
      // 追加 op 日志（unique(sessionId,seq) 兜底跨进程并发）
      await tx.canvasOp.create({
        data: {
          sessionId,
          seq: nextRevision,
          actor,
          op: op as unknown as Prisma.InputJsonValue,
        },
      });

      return { revision: nextRevision, patch };
    });
  }

  /**
   * 沿连线方向从 from 出发能否走到 to（from === to 算能：自环）。
   * 按层只查当前这一层的出边：只读得到 from 下游那一片，不随整块画布的连线数增长。
   *
   * 并发：applyOp 在 op 落表之前先做 revision CAS，同一画布的并发写只有一个能过 CAS，
   * 落空的那个整体重试、重新走到这里时已能读到先提交的那条边——跨进程也不会两边各连一半成环。
   */
  private async reaches(
    tx: Prisma.TransactionClient,
    sessionId: string,
    from: string,
    to: string,
  ): Promise<boolean> {
    if (from === to) return true;
    const seen = new Set([from]);
    let frontier = [from];
    while (frontier.length > 0) {
      const out = await tx.canvasEdge.findMany({
        where: { sessionId, source: { in: frontier } },
        select: { target: true },
      });
      const next: string[] = [];
      for (const { target } of out) {
        if (target === to) return true;
        if (!seen.has(target)) {
          seen.add(target);
          next.push(target);
        }
      }
      frontier = next;
    }
    return false;
  }

  /** 在事务内把 op 落到物化表并返回对应 patch。 */
  private async applyOpToTables(
    tx: Prisma.TransactionClient,
    sessionId: string,
    op: CanvasOpInput,
    revision: number,
  ): Promise<CanvasPatch> {
    switch (op.op) {
      case 'add_node': {
        const node = await tx.canvasNode.create({
          data: {
            sessionId,
            type: op.type,
            x: op.x ?? 0,
            y: op.y ?? 0,
            label: op.label ?? null,
            prompt: op.prompt ?? null,
            assetPath: op.assetPath ?? null,
            mediaGenerationId: op.mediaGenerationId ?? null,
            mediaChannel: op.mediaChannel ?? null,
            mediaModel: op.mediaModel ?? null,
            ...(op.mediaParams ? { mediaParams: op.mediaParams } : {}),
          },
        });
        // 建时就挂了资产（agent 摆附件）→ 带上 media JOIN，patch 里的节点立刻有 outputs
        const media = node.mediaGenerationId
          ? (await this.resolveMedia([node.mediaGenerationId])).get(
              node.mediaGenerationId,
            )
          : undefined;
        return { op: 'add_node', node: this.toNodeDto(node, media), revision };
      }
      case 'update_node': {
        const existing = await tx.canvasNode.findFirst({
          where: { id: op.nodeId, sessionId },
        });
        if (!existing) {
          throw new BusinessException(
            ErrorCodes.CANVAS_NODE_NOT_FOUND,
            HttpStatus.NOT_FOUND,
          );
        }
        const node = await tx.canvasNode.update({
          where: { id: op.nodeId },
          data: {
            ...(op.label !== undefined ? { label: op.label } : {}),
            ...(op.prompt !== undefined ? { prompt: op.prompt } : {}),
            ...(op.assetPath !== undefined ? { assetPath: op.assetPath } : {}),
            ...(op.mediaGenerationId !== undefined
              ? { mediaGenerationId: op.mediaGenerationId }
              : {}),
            ...(op.mediaChannel !== undefined
              ? { mediaChannel: op.mediaChannel }
              : {}),
            ...(op.mediaModel !== undefined
              ? { mediaModel: op.mediaModel }
              : {}),
            ...(op.mediaParams !== undefined
              ? { mediaParams: op.mediaParams }
              : {}),
            ...(op.x !== undefined ? { x: op.x } : {}),
            ...(op.y !== undefined ? { y: op.y } : {}),
            version: { increment: 1 },
          },
        });
        // 带上 media JOIN 状态：生成刚入队时（generate_media_node 回填 mediaGenerationId）
        // 这条 patch 是前端最早能拿到的信号，不带状态节点就一直显示「未生成」，
        // 直到 worker 真正开跑才变 —— 排队中的节点看起来像没被触发。
        const media = node.mediaGenerationId
          ? (await this.resolveMedia([node.mediaGenerationId])).get(
              node.mediaGenerationId,
            )
          : undefined;
        return {
          op: 'update_node',
          node: this.toNodeDto(node, media),
          revision,
        };
      }
      case 'remove_node': {
        const existing = await tx.canvasNode.findFirst({
          where: { id: op.nodeId, sessionId },
          select: { id: true },
        });
        if (!existing) {
          throw new BusinessException(
            ErrorCodes.CANVAS_NODE_NOT_FOUND,
            HttpStatus.NOT_FOUND,
          );
        }
        // 级联删相关边（source 或 target 命中）
        await tx.canvasEdge.deleteMany({
          where: {
            sessionId,
            OR: [{ source: op.nodeId }, { target: op.nodeId }],
          },
        });
        await tx.canvasNode.delete({ where: { id: op.nodeId } });
        return { op: 'remove_node', nodeId: op.nodeId, revision };
      }
      case 'add_edge': {
        // 类型契约校验（CANVAS_NODE_IO）：target 不接受 source 的输出类型即拒绝，
        // 用户拖线与 agent connect_nodes 走同一条路径，前端拦不住的这里也拦。
        // 只作用于新增，历史遗留的非法边不动。
        const ends = await tx.canvasNode.findMany({
          where: { sessionId, id: { in: [op.source, op.target] } },
          select: { id: true, type: true },
        });
        const src = ends.find((n) => n.id === op.source);
        const dst = ends.find((n) => n.id === op.target);
        if (!src || !dst) {
          throw new BusinessException(
            ErrorCodes.CANVAS_NODE_NOT_FOUND,
            HttpStatus.NOT_FOUND,
          );
        }
        if (
          !isCanvasNodeType(src.type) ||
          !isCanvasNodeType(dst.type) ||
          !canConnectNodeTypes(src.type, dst.type)
        ) {
          throw new BusinessException(
            ErrorCodes.CANVAS_EDGE_INVALID,
            HttpStatus.BAD_REQUEST,
          );
        }
        // 不许成环：生成按上游 → 下游等素材，环上的节点会互相等到天荒地老
        if (await this.reaches(tx, sessionId, op.target, op.source)) {
          throw new BusinessException(
            ErrorCodes.CANVAS_EDGE_CYCLE,
            HttpStatus.BAD_REQUEST,
          );
        }
        // 新边接在该终点入边的末尾（applyOp 按会话串行，取最大序号 + 1 不会撞）
        const last = await tx.canvasEdge.aggregate({
          where: { sessionId, target: op.target },
          _max: { position: true },
        });
        // 幂等：同 (sessionId,source,target) 已存在则复用（unique 约束），顺序不变
        const edge = await tx.canvasEdge.upsert({
          where: {
            sessionId_source_target: {
              sessionId,
              source: op.source,
              target: op.target,
            },
          },
          create: {
            sessionId,
            source: op.source,
            target: op.target,
            position: (last._max.position ?? -1) + 1,
          },
          update: {},
        });
        return { op: 'add_edge', edge: this.toEdgeDto(edge), revision };
      }
      case 'remove_edge': {
        await tx.canvasEdge.deleteMany({
          where: { id: op.edgeId, sessionId },
        });
        return { op: 'remove_edge', edgeId: op.edgeId, revision };
      }
      case 'clear': {
        // 一次清空：删全部连线 + 全部节点（先边后点，虽无 FK 约束，语义清晰）
        await tx.canvasEdge.deleteMany({ where: { sessionId } });
        await tx.canvasNode.deleteMany({ where: { sessionId } });
        return { op: 'clear', revision };
      }
      case 'reorder_inputs': {
        const edges = await tx.canvasEdge.findMany({
          where: { sessionId, target: op.nodeId },
          orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        });
        const ordered = reorderBySource(edges, op.sourceIds);
        for (const [position, e] of ordered.entries()) {
          if (e.position !== position) {
            await tx.canvasEdge.update({
              where: { id: e.id },
              data: { position },
            });
          }
        }
        return {
          op: 'reorder_inputs',
          nodeId: op.nodeId,
          edgeIds: ordered.map((e) => e.id),
          revision,
        };
      }
    }
  }

  /**
   * 节点位置更新：LWW，不占 revision、不进 op 日志、不 409。
   * 运行期也允许（位置是 presentation，不与 agent 结构写冲突）——但前端运行期禁拖以简化体验。
   */
  async moveNode(
    sessionId: string,
    nodeId: string,
    x: number,
    y: number,
    tenantId: string,
  ): Promise<void> {
    await this.assertOwner(sessionId, tenantId);
    const updated = await this.prisma.canvasNode.updateMany({
      where: { id: nodeId, sessionId },
      data: { x, y },
    });
    if (updated.count === 0) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NODE_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    await this.stream.publish(sessionId, {
      type: 'canvas_patch',
      payload: { op: 'move_node', nodeId, x, y },
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // helpers
  // ───────────────────────────────────────────────────────────────────────────

  /** 断言画布归属当前租户，返回 session 摘要。 */
  private async assertOwner(id: string, tenantId: string) {
    const s = await this.prisma.canvasSession.findFirst({
      where: { id, tenantId },
      select: {
        id: true,
        userId: true,
        status: true,
        revision: true,
        ...LOCK_COLUMNS,
      },
    });
    if (!s) {
      throw new BusinessException(
        ErrorCodes.CANVAS_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    return s;
  }

  /** 批量解析生成节点的最新 MediaVersion（generationId → {id,status}）。 */
  private async resolveMedia(
    generationIds: string[],
  ): Promise<Map<string, { id: string; status: string; mock: boolean }>> {
    const map = new Map<
      string,
      { id: string; status: string; mock: boolean }
    >();
    if (generationIds.length === 0) return map;
    const versions = await this.prisma.mediaVersion.findMany({
      where: { generationId: { in: generationIds } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, generationId: true, status: true, mock: true },
    });
    for (const v of versions) {
      if (!map.has(v.generationId)) {
        map.set(v.generationId, { id: v.id, status: v.status, mock: v.mock });
      }
    }
    return map;
  }

  private toNodeDto(
    n: {
      id: string;
      type: string;
      x: number;
      y: number;
      version: number;
      label: string | null;
      prompt: string | null;
      assetPath: string | null;
      mediaGenerationId: string | null;
      mediaChannel: string | null;
      mediaModel: string | null;
      mediaParams: unknown;
    },
    media?: { id: string; status: string; mock: boolean },
  ): CanvasNodeDto {
    // 库里可能留着已下线的类型（如历史的 text 节点）——调用方在 buildSnapshot 里已把它们
    // 过滤掉，这里的兜底只是类型收窄用，取一个无输入无输出的类型最不会引发误连线。
    const type: CanvasNodeType = isCanvasNodeType(n.type)
      ? n.type
      : 'image_upload';
    return {
      id: n.id,
      type,
      x: n.x,
      y: n.y,
      version: n.version,
      label: n.label,
      prompt: n.prompt,
      assetPath: n.assetPath,
      mediaGenerationId: n.mediaGenerationId,
      mediaChannel: n.mediaChannel,
      mediaModel: n.mediaModel,
      // Json 列读出来是 JsonValue，收窄成 Record<string,string>；没配过就是 null
      mediaParams: n.mediaParams === null ? null : readParams(n.mediaParams),
      mediaVersionId: media?.id ?? null,
      mediaStatus: media?.status ?? null,
      mediaMock: media?.mock ?? false,
      outputs: deriveOutputs(type, media),
    };
  }

  private toEdgeDto(e: {
    id: string;
    source: string;
    target: string;
  }): CanvasEdgeDto {
    return { id: e.id, source: e.source, target: e.target };
  }
}

/**
 * Prisma 的 Json 列读出来是 JsonValue，收窄成 string[]（非数组 / 混类型一律当没圈定）。
 * 不用断言：外部数据的形状要在边界上用守卫收窄（CLAUDE.md §8）。
 */
/**
 * 档位画幅（`9:16` / `9x16`）→ 宽 / 高；认不出（`auto`、没设）返回 null。
 * 夹到 1:2 ～ 4:1，与前端占位画框（placeholderAspect）一致。
 */
function readFocusIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

/**
 * 按 sourceIds 重排入边：列出的上游按给定顺序排到最前（不存在的 id 忽略），
 * 没列出的保持原有相对顺序接在后面。
 */
export function reorderBySource<T extends { source: string }>(
  edges: readonly T[],
  sourceIds: readonly string[],
): T[] {
  const bySource = new Map(edges.map((e) => [e.source, e]));
  const listed = [...new Set(sourceIds)]
    .map((id) => bySource.get(id))
    .filter((e): e is T => !!e);
  const picked = new Set(listed);
  return [...listed, ...edges.filter((e) => !picked.has(e))];
}

/** 坐标上限：远超任何真实布局，挡住 1e308 这类会让网页画布平移失控的值 */
const NODE_COORD_MAX = 1_000_000;

/**
 * 节点字段的范围校验（用户 REST、服务端 agent、desktop、MCP 共用 applyOp 这一个入口）：
 * 超长 label 原本会在落库时撞列长度变成 500，并把 Prisma 报错原文带出去。
 */
function assertNodeFields(op: CanvasOpInput): void {
  if (op.op !== 'add_node' && op.op !== 'update_node') return;
  const badCoord = (v: number | undefined) =>
    v !== undefined && !(Number.isFinite(v) && Math.abs(v) <= NODE_COORD_MAX);
  if (
    (op.label != null && nodeLabelLength(op.label) > NODE_LABEL_MAX) ||
    badCoord(op.x) ||
    badCoord(op.y)
  ) {
    throw new BusinessException(
      ErrorCodes.CANVAS_NODE_FIELD_INVALID,
      HttpStatus.BAD_REQUEST,
    );
  }
}

/** inspect_node_media 等分析结果的上限（见 CanvasService.inspectMedia） */
const INSPECT_WAIT_MS = 20_000;

/** 分析表的状态 → 工具上的状态（库里只会有这四种，兜底按 pending） */
function inspectionStatus(status: string): MediaInspection['status'] {
  return status === 'done' || status === 'failed' || status === 'skipped'
    ? status
    : 'pending';
}
