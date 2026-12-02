/**
 * 时间映射（纯函数，单测见 timeline.test.ts）：成片时间 t → 当前视频轨片段与素材内时间、
 * 正在播放的音频与各自的素材时间 / 带淡入淡出的音量、当前字幕。预览播放器每帧按这些结果同步媒体元素。
 */
import {
  type AudioClip,
  clipDuration,
  type LaidOutClip,
  layoutVideoTrack,
  type OverlayClip,
  type SubtitleCue,
  type Transition,
  type VideoProject,
} from '@agent-test/video-schema';

export interface VideoFrame {
  laid: LaidOutClip;
  /** 素材内时间（秒）：视频 = inPoint + (t - start)；图片 = 片段内已显示的秒数 */
  sourceTime: number;
}

/**
 * t 处的视频轨片段。区间按 [start, end) 判定；t 落在成片末尾及之后时停在最后一段的末帧，
 * 这样播放到头 / 拖到最右时画面不会变黑。视频轨为空返回 null。
 */
export function videoFrameAt(project: Pick<VideoProject, 'video'>, t: number): VideoFrame | null {
  const laid = layoutVideoTrack(project);
  if (laid.length === 0) return null;
  const time = Math.max(0, t);
  const hit = laid.find((l) => time >= l.start && time < l.end) ?? laid[laid.length - 1];
  const local = Math.min(Math.max(0, time - hit.start), hit.end - hit.start);
  const sourceTime = hit.clip.type === 'video' ? hit.clip.inPoint + local : local;
  return { laid: hit, sourceTime };
}

export interface VideoLayers {
  /** 当前一段（转场期间是正在离开的那段） */
  a: VideoFrame;
  /** 转场期间叠进来的下一段；不在转场里为 null */
  b: VideoFrame | null;
  /** a → b 的转场；不在转场里为 null */
  transition: Transition | null;
  /** 转场进度：开始时 1、结束时 0（同 xfade）；不在转场里为 1 */
  progress: number;
}

const frameOf = (laid: LaidOutClip, time: number): VideoFrame => {
  const local = Math.min(Math.max(0, time - laid.start), laid.end - laid.start);
  return { laid, sourceTime: laid.clip.type === 'video' ? laid.clip.inPoint + local : local };
};

/** t 处的画面层：平时一层；落在转场重叠区里时两层 + 转场与进度（预览按这个合成） */
export function videoLayersAt(project: Pick<VideoProject, 'video'>, t: number): VideoLayers | null {
  const a = videoFrameAt(project, t);
  if (!a) return null;
  const time = Math.max(0, t);
  const next = layoutVideoTrack(project)[a.laid.index + 1];
  const d = a.laid.transitionOut;
  if (!next || d <= 0 || time < next.start || time >= a.laid.end) return { a, b: null, transition: null, progress: 1 };
  return {
    a,
    b: frameOf(next, time),
    transition: a.laid.clip.transition ?? null,
    progress: Math.min(1, Math.max(0, 1 - (time - next.start) / d)),
  };
}

export interface OverlayFrame {
  clip: OverlayClip;
  /** 素材内时间（秒）：视频 = inPoint + (t - start)；图片 = 片段内已显示的秒数 */
  sourceTime: number;
}

/**
 * t 时刻要显示的叠加片段（区间 [start, start + 时长)），按叠放顺序：轨号小的在下、同一条轨按工程里的顺序。
 * 成片末尾之后不显示（导出也截掉了）。
 */
export function overlayFramesAt(project: Pick<VideoProject, 'video' | 'overlays'>, t: number): OverlayFrame[] {
  const laid = layoutVideoTrack(project);
  const total = laid.length ? laid[laid.length - 1].end : 0;
  if (t < 0 || t >= total) return [];
  return project.overlays
    .map((clip, i) => ({ clip, i, local: t - clip.start }))
    .filter(({ clip, local }) => local >= 0 && local < clipDuration(clip))
    .sort((a, b) => a.clip.track - b.clip.track || a.i - b.i)
    .map(({ clip, local }) => ({ clip, sourceTime: clip.type === 'video' ? clip.inPoint + local : local }));
}

/** 一段音频在成片里占的时长 */
export function audioSpan(clip: Pick<AudioClip, 'inPoint' | 'outPoint'>): number {
  return clip.outPoint - clip.inPoint;
}

/**
 * 淡入淡出系数（0～1）：local 为片段内时间。淡入段线性 0→1，淡出段线性 1→0，两者重叠时取小。
 */
export function fadeFactor(clip: Pick<AudioClip, 'inPoint' | 'outPoint' | 'fadeIn' | 'fadeOut'>, local: number): number {
  const span = audioSpan(clip);
  let f = 1;
  if (clip.fadeIn > 0 && local < clip.fadeIn) f = Math.min(f, local / clip.fadeIn);
  if (clip.fadeOut > 0 && local > span - clip.fadeOut) f = Math.min(f, (span - local) / clip.fadeOut);
  return Math.min(1, Math.max(0, f));
}

export interface AudioVoice {
  clip: AudioClip;
  /** 素材内时间 = inPoint + (t - start) */
  sourceTime: number;
  /** 实际增益 = volume × 淡入淡出系数（0～2，播放器写进 <audio>.volume 时再夹到 1） */
  gain: number;
}

/** t 时刻正在发声的音频轨片段（区间 [start, start + 时长)），按工程里的顺序；叠加视频的原声由它的 <video> 自己出 */
export function audioVoicesAt(project: Pick<VideoProject, 'audio'>, t: number): AudioVoice[] {
  const out: AudioVoice[] = [];
  for (const clip of project.audio) {
    const local = t - clip.start;
    if (local < 0 || local >= audioSpan(clip)) continue;
    out.push({ clip, sourceTime: clip.inPoint + local, gain: clip.volume * fadeFactor(clip, local) });
  }
  return out;
}

/** t 处显示的字幕（[start, end)）；重叠时取开始得最晚的那条（后出现的盖住先出现的） */
export function cueAt(cues: readonly SubtitleCue[], t: number): SubtitleCue | null {
  let hit: SubtitleCue | null = null;
  for (const cue of cues) {
    if (t >= cue.start && t < cue.end && (!hit || cue.start >= hit.start)) hit = cue;
  }
  return hit;
}

/** 时长显示：m:ss.s（超过一小时显示 h:mm:ss.s） */
export function formatTime(seconds: number): string {
  const s = Math.max(0, seconds);
  const tenths = Math.floor(s * 10 + 1e-6);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const sec = (tenths % 600) / 10;
  const ss = sec.toFixed(1).padStart(4, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
