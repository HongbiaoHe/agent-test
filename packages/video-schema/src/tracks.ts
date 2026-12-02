/**
 * 多轨的分轨规则（纯函数）：音频轨与视频叠加轨上的片段各带一个轨道号 track，同一条轨上的片段不重叠。
 * - assignTracks：按给定顺序逐个安放，原轨放得下就留在原轨，放不下换到最近的空位；最后把空出来的轨收掉；
 * - normalizeTracks：对整个工程做一遍（读文件、每次编辑之后）。旧工程所有片段都在第 0 轨，重叠的会被分开。
 */
import { clipDuration, MAX_TRACKS, type AudioClip, type OverlayClip, type VideoProject } from './project';

export interface TrackSpan {
  track: number;
  start: number;
  end: number;
}

/** 首尾相接不算重叠（留一点浮点余量） */
const EPS = 1e-6;
const overlaps = (a: TrackSpan, b: TrackSpan) => a.start < b.end - EPS && b.start < a.end - EPS;

/** 音频片段在成片时间轴上占的区间 */
export function audioTrackSpan(clip: AudioClip): TrackSpan {
  return { track: clip.track, start: clip.start, end: clip.start + (clip.outPoint - clip.inPoint) };
}

/** 叠加片段在成片时间轴上占的区间 */
export function overlayTrackSpan(clip: OverlayClip): TrackSpan {
  return { track: clip.track, start: clip.start, end: clip.start + clipDuration(clip) };
}

/**
 * 给每个片段定轨道号（返回值与 spans 一一对应）。
 * 按 order 的顺序逐个安放（缺省 = 数组顺序）：先放的占位，后放的在原轨放不下时依次试更大的轨号、再试更小的；
 * 轨数用完都放不下就留在原轨（允许重叠，总比丢片段好）。最后把用到的轨号压成连续的 0..n-1。
 */
export function assignTracks(
  spans: readonly TrackSpan[],
  order: readonly number[] = spans.map((_, i) => i),
  maxTracks = MAX_TRACKS,
): number[] {
  const placed: TrackSpan[][] = Array.from({ length: maxTracks }, () => []);
  const result = spans.map(() => 0);
  for (const i of order) {
    const span = spans[i];
    const wanted = Math.min(maxTracks - 1, Math.max(0, Math.round(span.track)));
    const candidates = [
      ...Array.from({ length: maxTracks - wanted }, (_, k) => wanted + k),
      ...Array.from({ length: wanted }, (_, k) => wanted - 1 - k),
    ];
    const track = candidates.find((t) => !placed[t].some((p) => overlaps(p, span))) ?? wanted;
    placed[track].push(span);
    result[i] = track;
  }
  const used = [...new Set(result)].sort((a, b) => a - b);
  return result.map((t) => used.indexOf(t));
}

/** 一组片段用了几条轨（轨号已连续时 = 最大轨号 + 1） */
export function trackCount(clips: readonly { track: number }[]): number {
  return clips.reduce((n, c) => Math.max(n, c.track + 1), 0);
}

function retrack<T extends { track: number }>(clips: readonly T[], tracks: readonly number[]): T[] | null {
  if (clips.every((c, i) => c.track === tracks[i])) return null;
  return clips.map((c, i) => (c.track === tracks[i] ? c : { ...c, track: tracks[i] }));
}

/** 把音频轨与叠加轨上重叠的片段分到别的轨、收掉空轨；已经规整时原样返回（同一个对象） */
export function normalizeTracks(project: VideoProject): VideoProject {
  const audio = retrack(project.audio, assignTracks(project.audio.map(audioTrackSpan)));
  const overlays = retrack(project.overlays, assignTracks(project.overlays.map(overlayTrackSpan)));
  if (!audio && !overlays) return project;
  return { ...project, audio: audio ?? project.audio, overlays: overlays ?? project.overlays };
}
