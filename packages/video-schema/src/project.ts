import { z } from 'zod';
import { normalizeTracks } from './tracks';
import { effectiveTransitions, TransitionSchema } from './transitions';

/**
 * desktop 视频剪辑工程（`<工作区>/videos/<名字>.sparkvideo.json`）。
 *
 * 轨道：
 * - 视频主轨（video）：片段按数组顺序拼接；视频片段可裁入出点、调原声音量，
 *   图片片段按 duration 秒显示（片尾 Logo 等）；片段上的 transition 是它到下一段的转场，前后两段在转场时长内
 *   叠在一起播（成片变短，见 transitions.ts），没有转场时首尾相接；成片时长 = 主轨总长；
 * - 视频叠加轨（overlays）：任意多段，各自有在成片里的起点 start 与轨道号 track，和主轨并行、盖在主轨画面上
 *   （插入镜头、Logo、贴图）；track 越大越靠上（盖住更小的）。铺满画布：视频等比缩放后补黑边（整幅盖住下层），
 *   图片等比缩放、四周与透明处透出下层；视频的原声与主轨一起混音；没有转场；
 * - 音频轨（audio）：任意多段，各自有起点 start 与轨道号 track，可并行，导出时混音；每段标用途 role（配音 / 音乐 / 音效）；
 * - 字幕（subtitles）：一组带起止时间的文本，全局一套样式（预设）。
 * 同一条轨上的片段不重叠：读进来时由 normalizeTracks 把重叠的分到别的轨（旧工程没有 track 字段，全在第 0 轨）。
 * 画布取输出宽高；主轨上尺寸不同的片段等比缩放后补黑边。
 *
 * 素材 src 一律是**工作区相对路径**（不能是绝对路径、不能用 .. 跳出工作区）：
 * 工程与素材随工作区整体搬走仍可用，agent 也能用文件工具直接改。
 * 结构带 version；转场、叠加轨、轨道号都是带默认值的新增字段，旧文件照常能读，所以 version 没有变。
 */

export const VIDEO_PROJECT_VERSION = 1;
export const PROJECT_FILE_SUFFIX = '.sparkvideo.json';
/** 工程文件默认目录（工作区相对） */
export const PROJECTS_DIR = 'videos';
/** 导出成片的目录（工作区相对） */
export const EXPORTS_DIR = 'exports';

/** 工作区相对路径：非空、不以 / 开头、不含 .. 段、不含反斜杠 */
export const WorkspacePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (p) => !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((seg) => seg === '..'),
    '必须是工作区内的相对路径（不能以 / 开头，不能含 ..）',
  );

const Id = z.string().min(1).max(64);
const Seconds = z.number().finite().nonnegative();
const Volume = z.number().min(0).max(2);
const Dimension = z.number().int().positive().max(8192);

/** 音频轨 / 视频叠加轨各自最多几条 */
export const MAX_TRACKS = 8;
/** 轨道号：从 0 起。音频 0 是最上面一条；叠加轨 0 紧贴主轨，越大越靠上 */
const TrackIndex = z
  .number()
  .int()
  .min(0)
  .max(MAX_TRACKS - 1)
  .default(0);

const outAfterIn = (c: { inPoint: number; outPoint: number }) => c.outPoint > c.inPoint;
const outWithinSource = (c: { outPoint: number; sourceDuration: number }) => c.outPoint <= c.sourceDuration + 1e-6;

/** 视频素材片段的公共字段（主轨与叠加轨共用） */
const videoClipFields = {
  id: Id,
  type: z.literal('video'),
  src: WorkspacePathSchema,
  /** 素材本身的时长（秒，ffprobe 读出） */
  sourceDuration: z.number().finite().positive(),
  /** 截取区间 [inPoint, outPoint)，单位秒 */
  inPoint: Seconds,
  outPoint: z.number().finite().positive(),
  /** 原声音量，0 = 静音，1 = 原始 */
  volume: Volume.default(1),
  width: Dimension,
  height: Dimension,
  /** 来源：生成产物的 versionId（仅记录用，不参与渲染） */
  versionId: z.string().optional(),
};

/** 图片片段的公共字段（主轨与叠加轨共用） */
const imageClipFields = {
  id: Id,
  type: z.literal('image'),
  src: WorkspacePathSchema,
  /** 在成片里显示的秒数 */
  duration: z.number().finite().positive().max(600),
  width: Dimension,
  height: Dimension,
  versionId: z.string().optional(),
};

export const VideoClipSchema = z
  .object({
    ...videoClipFields,
    /** 到下一段的转场 */
    transition: TransitionSchema.optional(),
  })
  .refine(outAfterIn, { message: '出点必须大于入点', path: ['outPoint'] })
  .refine(outWithinSource, { message: '出点不能超过素材时长', path: ['outPoint'] });

export const ImageClipSchema = z.object({
  ...imageClipFields,
  /** 到下一段的转场 */
  transition: TransitionSchema.optional(),
});

export const TrackClipSchema = z.union([VideoClipSchema, ImageClipSchema]);

/** 叠加轨片段在时间轴上的位置：成片里的起点（秒）+ 第几条叠加轨 */
const overlayPlacement = { start: Seconds, track: TrackIndex };

export const OverlayVideoClipSchema = z
  .object({ ...videoClipFields, ...overlayPlacement })
  .refine(outAfterIn, { message: '出点必须大于入点', path: ['outPoint'] })
  .refine(outWithinSource, { message: '出点不能超过素材时长', path: ['outPoint'] });

export const OverlayImageClipSchema = z.object({ ...imageClipFields, ...overlayPlacement });

export const OverlayClipSchema = z.union([OverlayVideoClipSchema, OverlayImageClipSchema]);

/**
 * 音频片段的用途：voice = 配音 / 人声，music = 背景音乐，sfx = 音效。
 * 只给检查规则用（如「人声被音乐盖住」），不影响混音；旧工程没有这个字段，按 music 处理。
 */
export const AUDIO_ROLES = ['voice', 'music', 'sfx'] as const;
export type AudioRole = (typeof AUDIO_ROLES)[number];

export const AudioClipSchema = z
  .object({
    id: Id,
    src: WorkspacePathSchema,
    role: z.enum(AUDIO_ROLES).default('music'),
    /** 第几条音频轨（0 = 最上面一条）；只影响时间线上画在哪一行，混音不看它 */
    track: TrackIndex,
    sourceDuration: z.number().finite().positive(),
    /** 在成片时间轴上的起点（秒） */
    start: Seconds,
    inPoint: Seconds,
    outPoint: z.number().finite().positive(),
    volume: Volume.default(1),
    fadeIn: Seconds.default(0),
    fadeOut: Seconds.default(0),
    versionId: z.string().optional(),
  })
  .refine(outAfterIn, { message: '出点必须大于入点', path: ['outPoint'] })
  .refine(outWithinSource, { message: '出点不能超过素材时长', path: ['outPoint'] })
  .refine((c) => c.fadeIn + c.fadeOut <= c.outPoint - c.inPoint + 1e-6, {
    message: '淡入淡出总时长不能超过这段音频的时长',
    path: ['fadeOut'],
  });

export const SUBTITLE_STYLES = ['bottom-outline', 'bottom-box', 'top'] as const;
export type SubtitleStyle = (typeof SUBTITLE_STYLES)[number];

export const SubtitleCueSchema = z
  .object({
    id: Id,
    start: Seconds,
    end: z.number().finite().positive(),
    text: z.string().trim().min(1).max(500),
  })
  .refine((c) => c.end > c.start, { message: '字幕结束时间必须晚于开始时间', path: ['end'] });

export const CanvasSchema = z.object({
  width: Dimension,
  height: Dimension,
  fps: z.number().int().min(1).max(60).default(30),
});

export const VideoProjectSchema = z.object({
  version: z.literal(VIDEO_PROJECT_VERSION),
  name: z.string().trim().min(1).max(200),
  canvas: CanvasSchema,
  video: z.array(TrackClipSchema).max(500),
  overlays: z.array(OverlayClipSchema).max(200).default([]),
  audio: z.array(AudioClipSchema).max(200),
  subtitles: z.object({
    style: z.enum(SUBTITLE_STYLES).default('bottom-outline'),
    cues: z.array(SubtitleCueSchema).max(2000),
  }),
});

export type VideoClip = z.output<typeof VideoClipSchema>;
export type ImageClip = z.output<typeof ImageClipSchema>;
export type TrackClip = z.output<typeof TrackClipSchema>;
export type OverlayClip = z.output<typeof OverlayClipSchema>;
export type AudioClip = z.output<typeof AudioClipSchema>;
export type SubtitleCue = z.output<typeof SubtitleCueSchema>;
export type Canvas = z.output<typeof CanvasSchema>;
export type VideoProject = z.output<typeof VideoProjectSchema>;

export type ParseResult =
  | { ok: true; project: VideoProject }
  | { ok: false; issues: string[] };

/**
 * 结构校验（zod）+ 语义校验（id 全局唯一），再把同一条轨上重叠的片段分到别的轨（normalizeTracks）。
 * issues 形如 `video.0.outPoint: 出点不能超过素材时长`。
 */
export function parseProject(raw: unknown): ParseResult {
  const parsed = VideoProjectSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(根)'}: ${i.message}`),
    };
  }
  const project = parsed.data;
  const seen = new Set<string>();
  const issues: string[] = [];
  const ids = [
    ...project.video.map((c) => c.id),
    ...project.overlays.map((c) => c.id),
    ...project.audio.map((c) => c.id),
    ...project.subtitles.cues.map((c) => c.id),
  ];
  for (const id of ids) {
    if (seen.has(id)) issues.push(`id 重复：${id}`);
    seen.add(id);
  }
  return issues.length ? { ok: false, issues } : { ok: true, project: normalizeTracks(project) };
}

/** 视频片段（主轨或叠加轨）在成片里占的时长 */
export function clipDuration(clip: TrackClip | OverlayClip): number {
  return clip.type === 'video' ? clip.outPoint - clip.inPoint : clip.duration;
}

/** 所有带画面的片段：主轨 + 叠加轨（要逐个读素材、查音轨时用） */
export function visualClips(project: Pick<VideoProject, 'video' | 'overlays'>): Array<TrackClip | OverlayClip> {
  return [...project.video, ...project.overlays];
}

export interface LaidOutClip {
  clip: TrackClip;
  index: number;
  /** 在成片里的起止时间（秒）；有转场时与相邻片段重叠 */
  start: number;
  end: number;
  /** 与上一段 / 下一段重叠的转场时长（实际生效的，见 effectiveTransitions）；没有为 0 */
  transitionIn: number;
  transitionOut: number;
}

/** 视频轨布局：按顺序拼接，有转场的接缝处下一段提前 d 秒开始（与上一段重叠） */
export function layoutVideoTrack(project: Pick<VideoProject, 'video'>): LaidOutClip[] {
  const durations = project.video.map(clipDuration);
  const overlaps = effectiveTransitions(
    project.video.map((c) => c.transition),
    durations,
  );
  let t = 0;
  return project.video.map((clip, index) => {
    const start = t;
    const end = start + durations[index];
    const transitionOut = overlaps[index] ?? 0;
    t = end - transitionOut;
    return { clip, index, start, end, transitionIn: overlaps[index - 1] ?? 0, transitionOut };
  });
}

/** 成片总时长 = 视频轨总时长（扣掉转场重叠；音频与字幕超出部分在导出时截掉） */
export function projectDuration(project: Pick<VideoProject, 'video'>): number {
  const laid = layoutVideoTrack(project);
  return laid.length ? laid[laid.length - 1].end : 0;
}

/** 新建空工程 */
export function emptyProject(name: string, canvas: { width: number; height: number; fps?: number }): VideoProject {
  return {
    version: VIDEO_PROJECT_VERSION,
    name,
    canvas: { width: canvas.width, height: canvas.height, fps: canvas.fps ?? 30 },
    video: [],
    overlays: [],
    audio: [],
    subtitles: { style: 'bottom-outline', cues: [] },
  };
}
