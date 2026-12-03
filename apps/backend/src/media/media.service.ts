import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue } from 'bullmq';
import {
  AbortRegistry,
  MEDIA_ABORTS,
  MEDIA_PAUSES,
} from '../agent/abort-registry';
import { AigcService } from '../aigc/aigc.service';
import { PublicUrlService } from '../aigc/public-url.service';
import {
  NO_REFERENCES,
  VOICE_CLONE_MODEL,
  VOICE_DEMO_MIN_CHARS,
  type AgentParamIssue,
  type ReferenceCounts,
} from '../aigc/aigc.agent';
import type {
  AigcMediaConfig,
  AigcMediaType,
  AigcTask,
} from '../aigc/aigc.types';
import { BusinessException } from '../common/errors/business.exception';
import { ErrorCodes } from '../common/errors/error-code';
import { PrismaService } from '../prisma/prisma.service';
import { StreamService } from '../events/stream.service';
import { signAssetToken } from './media-asset-token';
import { mockMediaEnabled } from './mock-media';
import { UPLOAD_MODEL, type MediaAssetType } from './media-upload.service';

/** 生成类型：与 aigc 任务类型一一对应（audio 配音、voice 克隆音色，产物都是音频文件）。 */
export type MediaType = AigcMediaType;

/** generation.type 是 String 列，收窄成生成类型；认不出按 image 处理（与历史行为一致）。 */
export function asMediaType(value: string): MediaType {
  return value === 'video' || value === 'audio' || value === 'voice'
    ? value
    : 'image';
}

/**
 * 配音的参考音频不收的格式（上游白名单 wav/mp3/pcm/ogg/opus，按 URL 后缀判定）。
 * 这两种多见于手机录音，提示 agent 先 clone_voice（克隆收 m4a/aac，产物是 wav）。
 */
const UNSUPPORTED_AUDIO_REF_EXTS = new Set(['m4a', 'aac']);

/** 跨会话「我的音色」最多列几条（给 agent 看，按时间倒序）。 */
export const MY_VOICES_MAX = 20;

/**
 * 资产根目录（懒读 env）：默认 <cwd>/data/media。
 * 为什么懒读而非模块加载期读：避免加载即依赖 env，且测试可临时覆盖。
 */
/** 拼接产物的 model 标记：不是模型名，用来在历史里认出"这条是拼出来的"。 */
export const CONCAT_MODEL = 'ffmpeg-concat';

export function mediaDataDir(): string {
  return process.env.MEDIA_DATA_DIR ?? join(process.cwd(), 'data', 'media');
}

/**
 * 回调对账（poll）的间隔与最多轮数：前 6 轮 10s（本地没开隧道时回调到不了，图片多在一分钟内出结果，
 * 早些查到对话里就早些显示），之后 30s；共 60 轮 ≈ 28 分钟，够 4k 视频跑完。
 */
export const RECONCILE_FAST_INTERVAL_MS = 10_000;
export const RECONCILE_FAST_ATTEMPTS = 6;
export const RECONCILE_INTERVAL_MS = 30_000;
export const RECONCILE_MAX_ATTEMPTS = 60;

/** 终态里的失败类：failed = 生成失败；cancelled = 用户停止 / aigc 侧取消。 */
export type MediaSettleStatus = 'failed' | 'cancelled';

/** agent 一次最多批量生成几个（需求：上限 10，默认 1）。 */
export const MEDIA_BATCH_MAX = 10;

/** 未完成状态：只有它们能被回调/对账推向终态（幂等的判据）。 */
export const MEDIA_OPEN_STATUSES = ['queued', 'generating'];
/**
 * 用户暂停：还没提交给 aigc 的版本冻结在这里，继续后重新入队。不算「进行中」（回调 / 对账不收它），
 * 但作为上游时与进行中同等对待：下游照样能引用它、照样等它（等待不计暂停的时间）。
 */
export const MEDIA_PAUSED = 'paused';

/**
 * 产物落盘用的扩展名：aigc 转存后的 GCS 链接自带后缀（.png / .mp4 / .mp3 / .wav），取它最准；
 * 认不出就按类型兜底。
 */
export function extFromUrl(url: string, type: MediaType): string {
  const match = /\.([a-z0-9]{2,4})(?:$|[?#])/i.exec(url);
  const ext = match?.[1]?.toLowerCase();
  if (
    ext &&
    ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mp3', 'wav', 'ogg', 'flac'].includes(
      ext,
    )
  ) {
    return ext;
  }
  if (type === 'video') return 'mp4';
  return type === 'audio' || type === 'voice' ? 'mp3' : 'png';
}

/**
 * 媒体生成业务层：建生成位/版本、重新生成、列历史、取资产路径。
 * 不直接调 aigc（接单是 processor 经 AigcService 干的事）；本层只管 DB + 入队 + 推流 + 回调收尾。
 */
@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stream: StreamService,
    @InjectQueue('media-gen') private readonly queue: Queue,
    // 对账单独一条队列：生成队列的槽位可能全被「等上游」的下游占着，对账排在那里会永远轮不到
    @InjectQueue('media-poll') private readonly pollQueue: Queue,
    @Inject(MEDIA_ABORTS) private readonly aborts: AbortRegistry,
    @Inject(MEDIA_PAUSES) private readonly pauses: AbortRegistry,
    private readonly aigc: AigcService,
    private readonly publicUrl: PublicUrlService,
  ) {}

  /**
   * 创建一个生成位 + 首个 queued 版本，入队后推一条 media_update(queued)。
   * 经 tool 调用时 userId 由 worker 传入（已可信，不再二次校验会话归属）。
   * 返回 { generationId, versionId } 供工具回传给前端做锚点。
   */
  async createGeneration(
    conversationId: string,
    userId: string,
    type: MediaType,
    prompt: string,
    referenceVersionIds?: string[],
    config?: Partial<AigcMediaConfig> | null,
  ): Promise<{ generationId: string; versionId: string }> {
    // 模型在建版本时就定下来并落库：界面上显示的、真提交给 aigc 的、事后审计看到的是同一份。
    // 节点没配 / 配的模型已下线 → 回落该类型默认模型（aigc 目录第一个）。
    const resolved = await this.aigc.resolveConfig(type, config);
    // 画布测试模式：以触发这一刻的开关为准（之后切换不影响这一单）
    const mock = await this.triggerMock(conversationId);

    // 入队前先校验参考图：不合法直接抛错，不建任何 DB 行（避免留下脏 generation）。
    await this.validateReferences(referenceVersionIds, userId, mock);

    const generation = await this.prisma.mediaGeneration.create({
      data: {
        conversationId,
        userId,
        type,
        versions: {
          create: {
            prompt,
            model: resolved.model,
            channel: resolved.channel,
            params: resolved.params,
            status: 'queued',
            mock,
            // 无参考时存 null（而非空数组）：list 接口再统一默认 []
            referenceVersionIds: referenceVersionIds ?? undefined,
          },
        },
      },
      include: { versions: true },
    });
    const version = generation.versions[0];

    // jobId=versionId：stop 时可按版本号定位并移除排队中的 job
    await this.queue.add(
      'generate',
      { versionId: version.id },
      { jobId: version.id },
    );
    // 入队后推流：前端据此 invalidate media query（设计 §前端职责）。仅状态变更推流。
    await this.publishUpdate(
      conversationId,
      generation.id,
      version.id,
      type,
      'queued',
    );

    return { generationId: generation.id, versionId: version.id };
  }

  /**
   * 对话 agent 的生成入口：先按目录严格校验（模型/档位/提示词/参考图张数），
   * 不合法直接把 issues 交回调用方（工具会原样回给模型改参重试），一行库都不建；
   * 合法则按 count 建 N 个独立生成位（各自一张卡、一条队列 job、各自推流）。
   * 参考图归属不合法时 createGeneration 抛 MEDIA_REF_INVALID（工具层兜住转成错误结果）。
   */
  async createAgentGenerations(
    conversationId: string,
    userId: string,
    type: MediaType,
    input: {
      prompt: string;
      model?: string;
      channel?: string;
      params?: Record<string, string>;
      referenceVersionIds?: string[];
      count: number;
    },
  ): Promise<
    | { ok: false; issues: AgentParamIssue[] }
    | {
        ok: true;
        config: AigcMediaConfig;
        generations: { generationId: string; versionId: string }[];
      }
  > {
    if (
      !Number.isInteger(input.count) ||
      input.count < 1 ||
      input.count > MEDIA_BATCH_MAX
    ) {
      return {
        ok: false,
        issues: [
          {
            field: 'count',
            value: String(input.count),
            message: `count 必须是 1–${MEDIA_BATCH_MAX} 的整数`,
          },
        ],
      };
    }
    // 先校验引用并按类型计数（图 / 视频 / 音频各自对照模型上限）；不合法抛 MEDIA_REF_INVALID
    const referenceCounts = await this.validateReferences(
      input.referenceVersionIds,
      userId,
    );
    if (type === 'audio') {
      const formatIssues = await this.unsupportedAudioRefIssues(
        input.referenceVersionIds ?? [],
      );
      if (formatIssues.length) return { ok: false, issues: formatIssues };
    }
    const prepared = await this.aigc.prepareAgentGeneration(type, {
      model: input.model,
      channel: input.channel,
      params: input.params,
      prompt: input.prompt,
      referenceCounts,
    });
    if (!prepared.ok) return prepared;

    const generations: { generationId: string; versionId: string }[] = [];
    for (let i = 0; i < input.count; i++) {
      generations.push(
        await this.createGeneration(
          conversationId,
          userId,
          type,
          input.prompt,
          input.referenceVersionIds,
          prepared.config,
        ),
      );
    }
    return { ok: true, config: prepared.config, generations };
  }

  /**
   * 对话 agent 的克隆音色入口（clone_voice）：用户上传的一段录音 → byteplus 复刻音色念 demoText，
   * 产物是一段音频（type=voice），之后作为 seed-audio 的参考音频（referenceVersionIds）给配音用。
   *
   * 落库形状与普通生成一致，只是源录音放在 referenceVersionIds（processor 提交时转成 source_audio_url），
   * 于是排队 / 接单 / 回调 / 对账 / 推流 / 卡片 / 重新生成全部复用。
   * 校验不过返回 issues（工具原样回给模型改参）；源录音归属不合法时 validateReferences 抛 MEDIA_REF_INVALID。
   */
  async createVoiceClone(
    conversationId: string,
    userId: string,
    input: { sourceVersionId: string; language: string; demoText: string },
  ): Promise<
    | { ok: false; issues: AgentParamIssue[] }
    | {
        ok: true;
        config: AigcMediaConfig;
        generation: { generationId: string; versionId: string };
      }
  > {
    const counts = await this.validateReferences(
      [input.sourceVersionId],
      userId,
    );
    const issues: AgentParamIssue[] = [];
    if (counts.audio !== 1) {
      issues.push({
        field: 'sourceVersionId',
        value: input.sourceVersionId,
        message: '源录音必须是用户上传（或此前生成）的音频版本',
      });
    }
    const demoChars = [...input.demoText].length;
    if (demoChars < VOICE_DEMO_MIN_CHARS) {
      issues.push({
        field: 'demoText',
        message: `demo 文案至少 ${VOICE_DEMO_MIN_CHARS} 个字符，当前 ${demoChars}`,
      });
    }
    // 语言取值、文案上限（目录 max_prompt）由目录严格校验；源录音不计入参考上限（走独立字段）
    const prepared = await this.aigc.prepareAgentGeneration('voice', {
      model: VOICE_CLONE_MODEL.model,
      channel: VOICE_CLONE_MODEL.channel,
      params: { language: input.language },
      prompt: input.demoText,
      referenceCounts: { ...NO_REFERENCES },
    });
    if (!prepared.ok) issues.push(...prepared.issues);
    if (!prepared.ok || issues.length) return { ok: false, issues };

    const generation = await this.createGeneration(
      conversationId,
      userId,
      'voice',
      input.demoText,
      [input.sourceVersionId],
      prepared.config,
    );
    return { ok: true, config: prepared.config, generation };
  }

  /**
   * 跨会话的「我的音色」：本人已完成的克隆（每个生成位取最新一个 done 版本），按时间倒序。
   * 只给 agent 看（list_media_models type=audio 附带），引用键就是 versionId。
   */
  async listMyVoices(userId: string): Promise<
    {
      versionId: string;
      demoText: string;
      language?: string;
      createdAt: string;
    }[]
  > {
    const versions = await this.prisma.mediaVersion.findMany({
      where: { status: 'done', generation: { userId, type: 'voice' } },
      orderBy: { createdAt: 'desc' },
      take: MY_VOICES_MAX * 3,
    });
    const seen = new Set<string>();
    const out: {
      versionId: string;
      demoText: string;
      language?: string;
      createdAt: string;
    }[] = [];
    for (const v of versions) {
      if (seen.has(v.generationId)) continue;
      seen.add(v.generationId);
      out.push({
        versionId: v.id,
        demoText: v.prompt,
        language: readParams(v.params).language,
        createdAt: v.createdAt.toISOString(),
      });
      if (out.length >= MY_VOICES_MAX) break;
    }
    return out;
  }

  /**
   * 配音参考音频的格式检查：上游按 URL 后缀拒 m4a / aac（接单期 400），在这里先拦下，
   * 免得先建出一张注定失败的卡片。上传的版本再看一眼原始文件名（prompt 存的就是它）。
   */
  private async unsupportedAudioRefIssues(
    referenceVersionIds: string[],
  ): Promise<AgentParamIssue[]> {
    if (referenceVersionIds.length === 0) return [];
    const found = await this.prisma.mediaVersion.findMany({
      where: { id: { in: referenceVersionIds } },
      include: { generation: true },
    });
    const issues: AgentParamIssue[] = [];
    for (const v of found) {
      if (asAssetType(v.generation.type) !== 'audio') continue;
      const exts = [v.url ?? '', v.model === UPLOAD_MODEL ? v.prompt : '']
        .map((s) => /\.([a-z0-9]{2,4})(?:$|[?#])/i.exec(s)?.[1]?.toLowerCase())
        .filter((e): e is string => !!e);
      const bad = exts.find((e) => UNSUPPORTED_AUDIO_REF_EXTS.has(e));
      if (!bad) continue;
      issues.push({
        field: 'referenceVersionIds',
        value: v.id,
        message: `配音的参考音频不支持 .${bad}：请先用 clone_voice 拿这段录音克隆音色（克隆支持 m4a/aac，产物是 wav），再引用克隆产物；或请用户改传 mp3 / wav`,
      });
    }
    return issues;
  }

  /**
   * 视频拼接：把若干段已生成的视频按给定顺序接成一条新视频。
   *
   * 复用生成那一整套（MediaGeneration + MediaVersion + media-gen 队列 + 推流），
   * 只是 worker 那头不调模型而是跑本地 ffmpeg（job 名 'concat'，见 MediaProcessor）。
   * 于是状态流转、资产接口、下游引用与生成节点完全一致，前端也不必为它另写一套。
   *
   * 源视频存进 referenceVersionIds：这个字段原本是"参考图"，这里是"被拼接的素材"——
   * 语义相近（都是本次产出所引用的既有版本），且顺序有意义，不另加列。
   */
  async createConcat(
    conversationId: string,
    userId: string,
    sourceVersionIds: string[],
  ): Promise<{ generationId: string; versionId: string }> {
    if (sourceVersionIds.length < 2) {
      throw new BusinessException(
        ErrorCodes.MEDIA_REF_INVALID,
        HttpStatus.BAD_REQUEST,
      );
    }
    // 拼接是本地 ffmpeg、不花钱，测试模式下照常真实执行；但只要有一段是占位素材，
    // 拼出来的成片也是占位内容，同样记为 mock（真实生成不能拿它当参考）
    const { mock } = await this.validateConcatSources(sourceVersionIds, userId);

    const generation = await this.prisma.mediaGeneration.create({
      data: {
        conversationId,
        userId,
        type: 'video',
        versions: {
          create: {
            // prompt 是必填列；拼接没有提示词，写一句人能看懂的说明，历史列表里也好认
            prompt: `Concatenate ${sourceVersionIds.length} clips`,
            model: CONCAT_MODEL,
            status: 'queued',
            mock,
            referenceVersionIds: sourceVersionIds,
          },
        },
      },
      include: { versions: true },
    });
    const version = generation.versions[0];

    // jobId=versionId：与生成一致，stop 时可按版本号定位并移除排队中的 job
    await this.queue.add(
      'concat',
      { versionId: version.id },
      { jobId: version.id },
    );
    await this.publishUpdate(
      conversationId,
      generation.id,
      version.id,
      'video',
      'queued',
    );
    return { generationId: generation.id, versionId: version.id };
  }

  /**
   * 拼接源校验：必须都是**本人**的**视频**版本，且已完成或还在排队 / 生成
   * （在途的由 worker 的 runConcat 逐个等到 done 再拼，与参考图边等边生成同一套）。
   */
  private async validateConcatSources(
    versionIds: string[],
    userId: string,
  ): Promise<{ mock: boolean }> {
    const versions = await this.prisma.mediaVersion.findMany({
      where: { id: { in: versionIds } },
      include: { generation: true },
    });
    const byId = new Map(versions.map((v) => [v.id, v]));
    for (const id of versionIds) {
      const v = byId.get(id);
      if (
        !v ||
        v.generation.userId !== userId ||
        v.generation.type !== 'video' ||
        // 还在排队 / 生成 / 暂停的源也收（worker 等齐了再拼）；失败 / 取消的、done 了却没文件的拒绝
        (v.status === 'done'
          ? !v.filePath && !v.url
          : !MEDIA_OPEN_STATUSES.includes(v.status) &&
            v.status !== MEDIA_PAUSED)
      ) {
        throw new BusinessException(
          ErrorCodes.MEDIA_REF_INVALID,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    return { mock: versions.some((v) => v.mock) };
  }

  /**
   * 重新生成：在同一 generation 下叠新版本（旧版本行与资产文件不动，历史可回看）。
   * prompt 缺省时沿用上一版（仅服务 API 直调；前端总是回传当前值）。
   * 校验归属：generation.userId === 调用者 userId。
   */
  async regenerate(
    generationId: string,
    userId: string,
    prompt?: string,
    referenceVersionIds?: string[],
  ): Promise<{ generationId: string; versionId: string }> {
    const generation = await this.prisma.mediaGeneration.findUnique({
      where: { id: generationId },
      include: { versions: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!generation || generation.userId !== userId) {
      throw new BusinessException(
        ErrorCodes.MEDIA_GENERATION_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }

    const last = generation.versions[0];
    // 用户上传的文件不是生成出来的，没有「照原样再来一次」可言
    if (last?.model === UPLOAD_MODEL) {
      throw new BusinessException(ErrorCodes.MEDIA_NOT_REGENERABLE);
    }
    // prompt 缺省沿用上一版；无上一版（理论不该发生）则报错而非建空 prompt 版本
    const finalPrompt = prompt ?? last?.prompt;
    if (!finalPrompt) {
      throw new BusinessException(
        ErrorCodes.MEDIA_VERSION_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    // 模型与档位沿用上一版——「重试」要的就是照原样再来一次。
    // 仍过一遍 resolveConfig：上一版用的模型可能已从 aigc 目录下线，那就回落默认模型。
    const resolved = await this.aigc.resolveConfig(
      asMediaType(generation.type),
      {
        channel: last?.channel ?? undefined,
        model: last?.model,
        params: readParams(last?.params),
      },
    );

    // 参考图缺省继承上一版（last.referenceVersionIds 是 Json，按 string[] 取）；
    // 显式传入则覆盖。无论来源都要过校验（继承的旧引用也可能已被改名/删除，理论上 done 版本不会，但仍统一校验）。
    const finalRefs =
      referenceVersionIds ??
      (Array.isArray(last?.referenceVersionIds)
        ? (last.referenceVersionIds as string[])
        : undefined);
    // 「重试」也按此刻的测试模式开关来，不沿用上一版是真是假
    const mock = await this.triggerMock(generation.conversationId);
    await this.validateReferences(finalRefs, userId, mock);

    const version = await this.prisma.mediaVersion.create({
      data: {
        generationId,
        prompt: finalPrompt,
        model: resolved.model,
        channel: resolved.channel,
        params: resolved.params,
        status: 'queued',
        mock,
        referenceVersionIds: finalRefs ?? undefined,
      },
    });

    // jobId=versionId：stop 时可按版本号定位并移除排队中的 job
    await this.queue.add(
      'generate',
      { versionId: version.id },
      { jobId: version.id },
    );
    await this.publishUpdate(
      generation.conversationId,
      generationId,
      version.id,
      generation.type as MediaType,
      'queued',
    );

    return { generationId, versionId: version.id };
  }

  /**
   * 会话级取消所有未完成的媒体生成（stop 端点用，设计见
   * docs/superpowers/specs/2026-06-11-stop-run-design.md）。
   *
   * - queued：先尝试从队列移除 job（jobId=versionId）；移除失败（job 刚被拾取为
   *   active，BullMQ 不允许 remove）则落到协作 abort 分支，由 processor 收尾。
   *   移除成功后本层直接把版本置 failed(用户已停止) 并推流。
   * - generating：mediaAborts.abort(versionId) 协作取消——视频轮询/参考图等待循环
   *   每轮检查 signal，processor 的 catch 统一落 failed。
   */
  async cancelByConversation(conversationId: string): Promise<void> {
    const versions = await this.prisma.mediaVersion.findMany({
      where: {
        status: { in: [...MEDIA_OPEN_STATUSES, MEDIA_PAUSED] },
        generation: { conversationId },
      },
      include: { generation: true },
    });

    for (const v of versions) {
      // 暂停中的没有 job、也没有 worker 攥着：直接作废
      if (v.status === MEDIA_PAUSED) {
        await this.markStatus(v, MEDIA_PAUSED, 'cancelled', '用户已停止');
        continue;
      }
      if (v.status === 'queued') {
        try {
          const job = await this.queue.getJob(v.id);
          if (job) {
            await job.remove();
            await this.prisma.mediaVersion.update({
              where: { id: v.id },
              data: {
                status: 'cancelled',
                error: '用户已停止',
                completedAt: new Date(),
              },
            });
            await this.publishUpdate(
              conversationId,
              v.generationId,
              v.id,
              v.generation.type as MediaType,
              'cancelled',
              '用户已停止',
            );
            continue;
          }
        } catch (e) {
          // job 刚被拾取为 active 时 remove 会抛错——落到下面的协作 abort 分支
          this.logger.warn(
            `media job 移除失败，转协作取消 versionId=${v.id}: ${String(e)}`,
          );
        }
      }
      this.aborts.abort(v.id);
      // 已提交给 aigc 的版本（有 providerTaskId）此刻没有 worker 攥着它——生成在 aigc 那头跑、
      // 结果靠回调回来，abort 信号没人收。所以本层直接判失败；之后到达的回调会因状态已终结被忽略。
      // aigc 未提供取消接口，云端那次生成会跑完，只是我们不再采纳它的结果。
      if (v.status === 'generating' && v.providerTaskId) {
        await this.settleFailed(
          v.id,
          v.generationId,
          conversationId,
          v.generation.type as MediaType,
          '用户已停止',
          'cancelled',
        );
      }
    }
  }

  /**
   * 暂停本会话里还没提交给 aigc 的生成（versionIds 缺省 = 全部；画布按节点暂停时传节点及其下游的版本）。
   *
   * - queued 且还在队列里：移出队列，直接落 paused；
   * - 已被 worker 拾取、还在等上游 / 等拼接源：经暂停注册表叫停，worker 收尾落 paused；
   * - 已经提交给 aigc（或正在本地拼接 / 模拟出片）：云端停不下来，跳过，照常完成。
   * 按创建顺序处理，与继续时的入队顺序一致。
   */
  async pauseVersions(
    conversationId: string,
    versionIds?: string[],
  ): Promise<{ paused: number; skipped: number }> {
    const versions = await this.prisma.mediaVersion.findMany({
      where: {
        status: { in: MEDIA_OPEN_STATUSES },
        generation: { conversationId },
        ...(versionIds ? { id: { in: versionIds } } : {}),
      },
      include: { generation: true },
      orderBy: { createdAt: 'asc' },
    });
    let paused = 0;
    let skipped = 0;
    for (const v of versions) {
      if (v.status === 'queued') {
        try {
          const job = await this.queue.getJob(v.id);
          if (job) {
            await job.remove();
            if (await this.markStatus(v, 'queued', MEDIA_PAUSED)) {
              paused++;
              continue;
            }
          }
        } catch (e) {
          // job 刚被拾取为 active 时 remove 会抛错——落到下面交给 worker 收尾
          this.logger.warn(
            `media job 移除失败，转 worker 暂停 versionId=${v.id}: ${String(e)}`,
          );
        }
      }
      if (!v.providerTaskId && this.pauses.abort(v.id)) paused++;
      else skipped++;
    }
    return { paused, skipped };
  }

  /**
   * 继续已暂停的生成：按创建顺序重新入队（上游先入队，worker 先拿到上游，等待不会互相卡住）。
   * versionIds 缺省 = 本会话全部暂停中的版本。
   */
  async resumeVersions(
    conversationId: string,
    versionIds?: string[],
  ): Promise<{ resumed: number }> {
    const versions = await this.prisma.mediaVersion.findMany({
      where: {
        status: MEDIA_PAUSED,
        generation: { conversationId },
        ...(versionIds ? { id: { in: versionIds } } : {}),
      },
      include: { generation: true },
      orderBy: { createdAt: 'asc' },
    });
    let resumed = 0;
    for (const v of versions) {
      // 同 jobId 的上一次 job（被暂停时结束的那次）还在队列记录里，不清掉的话新 job 会被去重吞掉
      await this.removeFinishedJob(v.id);
      if (!(await this.markStatus(v, MEDIA_PAUSED, 'queued'))) continue;
      await this.queue.add(
        v.model === CONCAT_MODEL ? 'concat' : 'generate',
        { versionId: v.id },
        { jobId: v.id },
      );
      resumed++;
    }
    return { resumed };
  }

  /** worker 在提交前被叫停：落 paused 并推流（只改还在进行中的版本）。 */
  async settlePaused(versionId: string): Promise<void> {
    const v = await this.prisma.mediaVersion.findUnique({
      where: { id: versionId },
      include: { generation: true },
    });
    if (v) await this.markStatus(v, 'generating', MEDIA_PAUSED);
  }

  /**
   * 清掉某版本已结束的 job 记录。刚被暂停的那次 job 可能还差一点点才结束（worker 正在收尾），
   * 这时 remove 会因为 job 仍是 active 而抛错——稍等重试，最多约 2 秒。
   */
  private async removeFinishedJob(versionId: string): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const job = await this.queue.getJob(versionId);
      if (!job) return;
      try {
        await job.remove();
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error(`上一次任务仍在收尾，稍后再试（versionId=${versionId}）`);
  }

  /** 带前置状态条件改状态（并发安全），改到了才推流。终态（cancelled）顺带记完成时间与原因。 */
  private async markStatus(
    v: {
      id: string;
      generationId: string;
      generation: { conversationId: string; type: string };
    },
    from: string,
    to: string,
    error?: string,
  ): Promise<boolean> {
    const terminal = to === 'cancelled';
    const r = await this.prisma.mediaVersion.updateMany({
      where: { id: v.id, status: from },
      data: {
        status: to,
        ...(terminal ? { error, completedAt: new Date() } : {}),
      },
    });
    if (r.count === 0) return false;
    await this.publishUpdate(
      v.generation.conversationId,
      v.generationId,
      v.id,
      v.generation.type as MediaType,
      to,
      error,
    );
    return true;
  }

  /**
   * 回调/对账的统一收尾：把 aigc 的任务终态落到对应的 MediaVersion 上。
   *
   * 幂等：回调可能重复投递（文档 §9.3），对账轮询也可能与回调抢跑——所有写入都带
   * `status in (queued, generating)` 条件，只有真正改到行的那一次才推流。
   * 返回值告诉调用方要不要继续等：pending = 任务还没到终态。
   */
  async applyTaskResult(
    task: AigcTask,
  ): Promise<'applied' | 'pending' | 'ignored'> {
    const version = await this.prisma.mediaVersion.findFirst({
      where: { providerTaskId: task.task_id },
      include: { generation: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!version) {
      this.logger.warn(`aigc 任务无对应版本 task=${task.task_id}`);
      return 'ignored';
    }
    if (!MEDIA_OPEN_STATUSES.includes(version.status)) return 'ignored';

    const type = asMediaType(version.generation.type);
    if (task.status === 'completed') {
      const url =
        task.output_data?.image_url ??
        task.output_data?.video_url ??
        task.output_data?.audio_url;
      if (!url) {
        return this.settleFailed(
          version.id,
          version.generationId,
          version.generation.conversationId,
          type,
          'aigc 报成功但没有产物地址',
        );
      }
      // 只存 aigc 的永久 CDN 地址，不转存本地：本地文件不随库走（换 worktree / 机器就丢），
      // 而 CDN 地址存库即可在任何环境取到。前端经 getVersionSource 拿到它直接从 CDN 取。
      const changed = await this.prisma.mediaVersion.updateMany({
        where: { id: version.id, status: { in: MEDIA_OPEN_STATUSES } },
        data: {
          status: 'done',
          url,
          completedAt: new Date(),
        },
      });
      if (changed.count === 0) return 'ignored';
      await this.publishUpdate(
        version.generation.conversationId,
        version.generationId,
        version.id,
        type,
        'done',
      );
      this.logger.log(
        `media 生成完成 versionId=${version.id} task=${task.task_id} url=${url}`,
      );
      return 'applied';
    }

    if (task.status === 'failed' || task.status === 'cancelled') {
      // error_data 是渠道原话（文档 §4.4：未脱敏、不给终端用户看），这里连码带话一起留库，
      // 排查与建映射表都靠它；前端只把它当技术细节展示在失败态里。
      const code = task.error_data?.code?.trim();
      const message = task.error_data?.message?.trim();
      const reason =
        [code, message].filter(Boolean).join(': ') || `任务 ${task.status}`;
      return this.settleFailed(
        version.id,
        version.generationId,
        version.generation.conversationId,
        type,
        reason,
        task.status,
      );
    }
    return 'pending';
  }

  /** 记下 aigc 的 task_id 与**实际生效**的档位（约束收窄后可能与用户选的不同）。 */
  async markSubmitted(
    versionId: string,
    taskId: string,
    config: AigcMediaConfig,
  ): Promise<void> {
    await this.prisma.mediaVersion.update({
      where: { id: versionId },
      data: {
        providerTaskId: taskId,
        channel: config.channel,
        model: config.model,
        params: config.params,
      },
    });
  }

  /**
   * 排一次延迟对账（poll）。回调是 best-effort（文档 §9.3：不保证必达，隧道没开就一条都到不了），
   * 所以每个提交出去的任务都配一条兜底轮询，直到终态或轮满。
   */
  async scheduleReconcile(versionId: string, attempt: number): Promise<void> {
    await this.pollQueue.add(
      'poll',
      { versionId, attempt },
      {
        jobId: `poll:${versionId}:${attempt}`,
        delay:
          attempt <= RECONCILE_FAST_ATTEMPTS
            ? RECONCILE_FAST_INTERVAL_MS
            : RECONCILE_INTERVAL_MS,
        removeOnComplete: true,
      },
    );
  }

  /**
   * 对账一轮：去 aigc 查这版的任务结果，到终态就落库；还没出结果就排下一轮，满轮判超时失败。
   * 由 media-poll 队列的 worker 执行（MediaPollProcessor）；media-gen 里升级前排下的老 poll 任务也走这里。
   * 单次查询失败（网络抖动等）不判死本版本——继续排下一轮，最坏由轮数封顶收敛。
   */
  async reconcile(versionId: string, attempt: number): Promise<void> {
    const version = await this.prisma.mediaVersion.findUnique({
      where: { id: versionId },
      include: { generation: true },
    });
    if (!version || !MEDIA_OPEN_STATUSES.includes(version.status)) return;
    // 还没提交出去（generate job 尚未跑到 submit）：本轮什么都做不了，等下一轮
    if (version.providerTaskId) {
      try {
        const task = await this.aigc.getTask(version.providerTaskId);
        if ((await this.applyTaskResult(task)) !== 'pending') return;
      } catch (e) {
        this.logger.warn(
          `对账查询失败（第 ${attempt} 轮）versionId=${versionId}：${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    }

    if (attempt >= RECONCILE_MAX_ATTEMPTS) {
      await this.settleFailed(
        versionId,
        version.generationId,
        version.generation.conversationId,
        asMediaType(version.generation.type),
        '生成超时：aigc 长时间未回结果',
      );
      return;
    }
    await this.scheduleReconcile(versionId, attempt + 1);
  }

  /**
   * 落 failed / cancelled + 推流（带 open 状态条件，重复回调不会覆盖已终结的版本）。
   * cancelled 只用于用户停止与 aigc 侧取消，前端据此显示「已取消」而不是「失败」。
   */
  async settleFailed(
    versionId: string,
    generationId: string,
    conversationId: string,
    type: MediaType,
    error: string,
    status: MediaSettleStatus = 'failed',
  ): Promise<'applied' | 'ignored'> {
    const changed = await this.prisma.mediaVersion.updateMany({
      where: { id: versionId, status: { in: MEDIA_OPEN_STATUSES } },
      data: { status, error, completedAt: new Date() },
    });
    if (changed.count === 0) return 'ignored';
    if (status === 'cancelled') {
      this.logger.log(`media 生成已取消 versionId=${versionId} ${error}`);
    } else {
      this.logger.error(`media 生成失败 versionId=${versionId} ${error}`);
    }
    await this.publishUpdate(
      conversationId,
      generationId,
      versionId,
      type,
      status,
      error,
    );
    return 'applied';
  }

  /**
   * 参考图给 aigc 用的公网地址（带签名，无鉴权路由，见 media-asset-token.ts）。
   * 没有公网基址（本机没开隧道且未配 PUBLIC_BASE_URL）时返回 null——调用方据此报清楚的错，
   * 而不是把一条 localhost 发出去让 aigc 那头下载失败、绕一圈才失败。
   */
  async publicAssetUrl(
    versionId: string,
    filePath: string,
  ): Promise<string | null> {
    const base = await this.publicUrl.baseUrl();
    if (!base) return null;
    return `${base}/media/public/assets/${filePath}?token=${signAssetToken(versionId)}`;
  }

  /** aigc 回调地址；没有公网基址时返回 undefined（此时只靠对账轮询拿结果）。 */
  async callbackUrl(): Promise<string | undefined> {
    const base = await this.publicUrl.baseUrl();
    return base ? `${base}/media/aigc/callback` : undefined;
  }

  /**
   * 这次触发的生成要不要走测试模式：看这块画布此刻的开关（画布生成以 sessionId 作 conversationId 记账；
   * Spark 会话查不到画布行，恒为真实生成）。开关开着、但当前环境禁用了测试模式 → 直接拒绝，
   * 绝不悄悄改走真实生成花钱。
   */
  private async triggerMock(conversationId: string): Promise<boolean> {
    const canvas = await this.prisma.canvasSession.findUnique({
      where: { id: conversationId },
      select: { mockMedia: true },
    });
    if (!canvas?.mockMedia) return false;
    if (!mockMediaEnabled()) {
      throw new BusinessException(ErrorCodes.CANVAS_MOCK_DISABLED);
    }
    return true;
  }

  /**
   * 校验参考素材版本的「合法性」：每个 id 必须存在、generation.type 是 image / video / audio（voice 按 audio 计）、归属同 userId。
   * status 允许 queued / generating / done（就绪性由 processor 执行时等待）；failed 与上传未发出的
   * staged 一律拒绝。任一不满足抛 MEDIA_REF_INVALID。空/未传则直接通过（参考可选）。
   * 返回按类型的计数，供 agent 侧对照模型的 image/video/audio_input_number 逐类校验。
   * 为什么一次 findMany 而非逐个查：减少往返，并用「查到数 < 传入数」捕获「不存在」（重复 id 同样会被它拦下）。
   */
  private async validateReferences(
    referenceVersionIds: string[] | undefined,
    userId: string,
    /** 本次是否模拟生成：真实生成不能拿模拟产物当参考（占位图发给 aigc 照样扣费，出来的东西没法用） */
    mock = false,
  ): Promise<ReferenceCounts> {
    if (!referenceVersionIds || referenceVersionIds.length === 0) {
      return { ...NO_REFERENCES };
    }

    const found = await this.prisma.mediaVersion.findMany({
      where: { id: { in: referenceVersionIds } },
      include: { generation: true },
    });

    // 不存在的 id（查到数不足）即非法
    if (found.length !== referenceVersionIds.length) {
      throw new BusinessException(
        ErrorCodes.MEDIA_REF_INVALID,
        HttpStatus.BAD_REQUEST,
      );
    }
    for (const v of found) {
      // status=failed 明确拒绝；queued/generating/paused/done 均视为合法（就绪性由 processor 等待）
      const validStatus =
        v.status === 'queued' ||
        v.status === 'generating' ||
        v.status === MEDIA_PAUSED ||
        v.status === 'done';
      const assetType = asAssetType(v.generation.type);
      const ok = validStatus && assetType && v.generation.userId === userId;
      if (!ok) {
        throw new BusinessException(
          ErrorCodes.MEDIA_REF_INVALID,
          HttpStatus.BAD_REQUEST,
        );
      }
    }
    if (!mock && found.some((v) => v.mock)) {
      throw new BusinessException(
        ErrorCodes.MEDIA_REF_MOCK,
        HttpStatus.BAD_REQUEST,
      );
    }
    const counts: ReferenceCounts = { ...NO_REFERENCES };
    for (const v of found) {
      const assetType = asAssetType(v.generation.type);
      if (assetType) counts[assetType]++;
    }
    return counts;
  }

  /**
   * 把一条消息带的附件转正：每个 id 必须是本会话、本人上传且仍是 staged 的版本，
   * 否则整体拒绝（MEDIA_ATTACHMENT_INVALID），一个都不改。通过则 staged → done，
   * 从此进资产清单、可被引用。返回按传入顺序的附件摘要，存进用户消息供重放与渲染。
   */
  async commitAttachments(
    conversationId: string,
    userId: string,
    versionIds: string[],
  ): Promise<MessageAttachment[]> {
    if (versionIds.length === 0) return [];
    const found = await this.prisma.mediaVersion.findMany({
      where: {
        id: { in: versionIds },
        model: UPLOAD_MODEL,
        status: 'staged',
        generation: { conversationId, userId },
      },
      include: { generation: true },
    });
    if (found.length !== versionIds.length) {
      throw new BusinessException(ErrorCodes.MEDIA_ATTACHMENT_INVALID);
    }
    await this.prisma.mediaVersion.updateMany({
      where: { id: { in: versionIds }, status: 'staged' },
      data: { status: 'done' },
    });
    const byId = new Map(found.map((v) => [v.id, v]));
    return versionIds.flatMap((id) => {
      const v = byId.get(id);
      const type = v ? asAssetType(v.generation.type) : null;
      if (!v || !type || !v.url) return [];
      return [
        {
          versionId: v.id,
          type,
          url: v.url,
          filename: v.prompt,
          contentType: readParams(v.params).contentType ?? '',
        },
      ];
    });
  }

  /**
   * 查一个已转正的上传资产（画布 agent 把附件摆成上传节点时用）：必须是本会话、本人上传、
   * 已随消息发出（done）的版本；不满足返回 null，由调用方回一句话给模型。
   */
  async findUploadedAsset(
    conversationId: string,
    userId: string,
    versionId: string,
  ): Promise<{
    generationId: string;
    type: MediaAssetType;
    filename: string;
  } | null> {
    const v = await this.prisma.mediaVersion.findFirst({
      where: {
        id: versionId,
        model: UPLOAD_MODEL,
        status: 'done',
        generation: { conversationId, userId },
      },
      include: { generation: true },
    });
    const type = v ? asAssetType(v.generation.type) : null;
    if (!v || !type) return null;
    return { generationId: v.generationId, type, filename: v.prompt };
  }

  /**
   * 同步进沙箱前的解析（sync_media_to_sandbox 用）：逐个 versionId 查出资产来源。
   * 只认本会话、本人、已 done 的版本（生成的与上传的都行），有 CDN 地址给 url、只有本地文件
   * （拼接产物）给 filePath；不满足的单独报原因，不连累其余。
   * 文件名：上传的用原始文件名（prompt 存的就是它），生成的用 `<type>.<ext>`。
   */
  async resolveSandboxSources(
    conversationId: string,
    userId: string,
    versionIds: string[],
  ): Promise<{
    sources: {
      versionId: string;
      type: MediaAssetType;
      filename: string;
      url: string | null;
      filePath: string | null;
    }[];
    errors: { versionId: string; reason: string }[];
  }> {
    const found = await this.prisma.mediaVersion.findMany({
      where: { id: { in: versionIds } },
      include: { generation: true },
    });
    const byId = new Map(found.map((v) => [v.id, v]));
    const sources: {
      versionId: string;
      type: MediaAssetType;
      filename: string;
      url: string | null;
      filePath: string | null;
    }[] = [];
    const errors: { versionId: string; reason: string }[] = [];
    for (const versionId of versionIds) {
      const v = byId.get(versionId);
      const type = v ? asAssetType(v.generation.type) : null;
      if (
        !v ||
        !type ||
        v.generation.conversationId !== conversationId ||
        v.generation.userId !== userId
      ) {
        errors.push({ versionId, reason: '本会话没有这个媒体版本' });
        continue;
      }
      if (v.status !== 'done' || (!v.url && !v.filePath)) {
        errors.push({
          versionId,
          reason: `资产还不可用（status=${v.status}）`,
        });
        continue;
      }
      // 生成产物：image / video / audio（配音与克隆音色都按 audio），后缀从 CDN 地址或本地文件名里取
      const filename =
        v.model === UPLOAD_MODEL
          ? v.prompt
          : `${type}.${extFromUrl(v.url ?? v.filePath ?? '', type)}`;
      sources.push({
        versionId,
        type,
        filename,
        url: v.url,
        filePath: v.filePath,
      });
    }
    return { sources, errors };
  }

  /**
   * 给对话 agent 看的模型目录（list_media_models）。audio 另附两样：
   * myVoices（本人克隆过的音色，跨会话可引用）与 voiceClone（clone_voice 可选的语言与文案长度）。
   */
  async agentModelCatalog(type: MediaType, userId: string) {
    const catalog = await this.aigc.agentCatalog(type);
    if (type !== 'audio') return catalog;
    const [myVoices, voiceClone] = await Promise.all([
      this.listMyVoices(userId),
      this.aigc.voiceCloneSpec(),
    ]);
    return {
      ...catalog,
      myVoices,
      myVoicesNote:
        '用户克隆过的音色：把 versionId 放进 generate_audio 的 referenceVersionIds（model 用 seed-audio-1.0）即可用该音色配音',
      voiceClone: voiceClone && {
        ...voiceClone,
        minDemoChars: VOICE_DEMO_MIN_CHARS,
        note: 'clone_voice 的 language 传 value；必须与录音实际语种一致（不支持跨语言复刻）',
      },
    };
  }

  /** 画布 agent 给生成节点设模型前的校验（见 AigcService.prepareNodeConfig）。 */
  prepareNodeConfig(
    type: 'image' | 'video' | 'audio',
    req: Parameters<AigcService['prepareNodeConfig']>[1],
  ) {
    return this.aigc.prepareNodeConfig(type, req);
  }

  /**
   * 列出会话下全部生成位（含全部版本，均按 createdAt desc）。
   * 归属校验：仅返回该 userId 的生成位（多租户隔离经 userId 关联）。
   */
  async listForConversation(conversationId: string, userId: string) {
    const generations = await this.prisma.mediaGeneration.findMany({
      // 上传了但还没随消息发出的附件（staged）不算会话资产：不进清单、前端也不展示
      where: {
        conversationId,
        userId,
        versions: { none: { status: 'staged' } },
      },
      orderBy: { createdAt: 'desc' },
      include: { versions: { orderBy: { createdAt: 'desc' } } },
    });
    // 每个 version 的 referenceVersionIds 归一为 string[]（Json? 可能是 null/数组）→ 前端无需判空
    return generations.map((g) => ({
      ...g,
      versions: g.versions.map((v) => ({
        ...v,
        referenceVersionIds: Array.isArray(v.referenceVersionIds)
          ? (v.referenceVersionIds as string[])
          : [],
      })),
    }));
  }

  /**
   * 取某版本资产的来源：aigc 产物给 CDN 地址（前端直接从 CDN 取），
   * 本地拼接产物 / 未回填的历史版本给 null（前端再走 getVersionAsset 拉本地文件）。
   * 归属与就绪校验同 getVersionAsset。
   */
  async getVersionSource(
    versionId: string,
    userId: string,
  ): Promise<{ url: string | null }> {
    const version = await this.findOwnedVersion(versionId, userId);
    if (version.status !== 'done' || (!version.url && !version.filePath)) {
      throw new BusinessException(
        ErrorCodes.MEDIA_ASSET_NOT_READY,
        HttpStatus.CONFLICT,
      );
    }
    return { url: version.url };
  }

  /**
   * 取某版本本地资产的绝对路径 + MIME（供 controller 流式下载）。
   * 校验归属：version → generation.userId === userId。没有本地文件（未完成或只有 CDN 地址）则报 NOT_READY。
   */
  async getVersionAsset(
    versionId: string,
    userId: string,
  ): Promise<{ absPath: string; mimeType: string }> {
    const version = await this.findOwnedVersion(versionId, userId);
    if (version.status !== 'done' || !version.filePath) {
      throw new BusinessException(
        ErrorCodes.MEDIA_ASSET_NOT_READY,
        HttpStatus.CONFLICT,
      );
    }
    return {
      absPath: join(mediaDataDir(), version.filePath),
      mimeType: mimeForFilePath(version.filePath),
    };
  }

  /** 按 id 取版本并校验归属（不存在与不归属都报 NOT_FOUND，不泄露存在性）。 */
  private async findOwnedVersion(versionId: string, userId: string) {
    const version = await this.prisma.mediaVersion.findUnique({
      where: { id: versionId },
      include: { generation: true },
    });
    if (!version || version.generation.userId !== userId) {
      throw new BusinessException(
        ErrorCodes.MEDIA_VERSION_NOT_FOUND,
        HttpStatus.NOT_FOUND,
      );
    }
    return version;
  }

  /** 统一推一条 media_update（仅状态变更时调用）。 */
  private async publishUpdate(
    conversationId: string,
    generationId: string,
    versionId: string,
    type: MediaType,
    status: string,
    error?: string,
  ): Promise<void> {
    await this.stream.publish(conversationId, {
      type: 'media_update',
      payload: { generationId, versionId, type, status, error },
    });
  }
}

/** 用户消息里存的一个附件（随 content.attachments 落库，worker 重放、前端气泡都读它）。 */
export interface MessageAttachment {
  versionId: string;
  type: MediaAssetType;
  url: string;
  filename: string;
  contentType: string;
}

/**
 * generation.type 是 String 列，收窄成资产类型；认不出返回 null。
 * voice（克隆音色）的产物就是一段音频文件：作参考、同步进沙箱时都按 audio 处理。
 */
export function asAssetType(value: string): MediaAssetType | null {
  if (value === 'voice') return 'audio';
  return value === 'image' || value === 'video' || value === 'audio'
    ? value
    : null;
}

/**
 * Prisma 的 Json 列读出来是 JsonValue，收窄成 Record<string,string>
 * （非对象 / 含非字符串值的键一律丢掉）。不用断言：外部数据在边界上用守卫收窄（CLAUDE.md §8）。
 */
export function readParams(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** 由文件后缀推 Content-Type（资产文件名 = <versionId>.<ext>）。 */
export function mimeForFilePath(filePath: string): string {
  if (filePath.endsWith('.mp4')) return 'video/mp4';
  if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg'))
    return 'image/jpeg';
  return 'image/png';
}
