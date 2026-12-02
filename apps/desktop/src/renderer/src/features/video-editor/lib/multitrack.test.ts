/** 多轨：上下拖换轨、主轨 ↔ 叠加轨互转、叠加片段的裁剪 / 分割 / 复制 / 导入、预览取层、编辑后自动分轨 */
import { layoutVideoTrack, type OverlayClip, parseProject, projectDuration, type VideoProject } from '@agent-test/video-schema';
import { describe, expect, it } from 'vitest';
import type { VideoMediaProbe } from '../../../../../shared/rpc';
import { docReducer, initialDocState } from './document';
import { addImportedMedia, removeSelection } from './edit';
import { sampleProject } from './fixtures';
import { overlayFramesAt } from './timeline';
import { applyDrag, duplicateSelection, snapTargets, spanOf, splitSelectionAt } from './timeline-edit';

const valid = (p: unknown) => expect(parseProject(p)).toMatchObject({ ok: true });
const tracks = (clips: readonly { id: string; track: number }[]) => Object.fromEntries(clips.map((c) => [c.id, c.track]));

/** 样例工程 + 两段叠加：cut 视频 [1, 3) 在第 0 轨，logo 图片 [2, 5) 在第 1 轨 */
function withOverlays(): VideoProject {
  const overlays: OverlayClip[] = [
    { id: 'cut', type: 'video', src: 'media/cut.mp4', sourceDuration: 6, inPoint: 1, outPoint: 3, volume: 1, width: 1080, height: 1920, start: 1, track: 0 },
    { id: 'logo', type: 'image', src: 'media/logo.png', duration: 3, width: 512, height: 512, start: 2, track: 1 },
  ];
  return { ...sampleProject(), overlays };
}

describe('音频换轨', () => {
  it('上下拖换轨：落点空着就过去，空出来的轨收掉', () => {
    // vo [3, 8) 在第 1 轨：向右拖到 [5.5, 10.5) 并上移一行 → 第 0 轨（bgm [1, 5) 后面），只剩一条轨
    const r = applyDrag(sampleProject(), { kind: 'audio', id: 'vo', mode: 'move' }, 2.5, null, -1);
    expect(tracks(r.project.audio)).toEqual({ bgm: 0, vo: 0 });
    expect(spanOf(r.project, 'audio', 'vo')).toEqual({ start: 5.5, end: 10.5 });
    expect(r.selection).toEqual({ kind: 'audio', id: 'vo' });
    valid(r.project);
  });

  it('落点被占：被拖的那段落到最近的空轨，别的片段不动', () => {
    // vo 原地上移一行，与 bgm [1, 5) 重叠 → 还是留在第 1 轨
    const r = applyDrag(sampleProject(), { kind: 'audio', id: 'vo', mode: 'move' }, 0, null, -1);
    expect(tracks(r.project.audio)).toEqual({ bgm: 0, vo: 1 });
  });

  it('拖到最下面的空轨：新开一条；原来那条空了就收掉，轨号保持连续', () => {
    const r = applyDrag(sampleProject(), { kind: 'audio', id: 'bgm', mode: 'move' }, 0, null, 2);
    expect(tracks(r.project.audio)).toEqual({ vo: 0, bgm: 1 });
    valid(r.project);
  });

  it('拖边裁剪不换轨，哪怕指针上下动了', () => {
    const r = applyDrag(sampleProject(), { kind: 'audio', id: 'vo', mode: 'end' }, -1, null, 0);
    expect(tracks(r.project.audio)).toEqual({ bgm: 0, vo: 1 });
    expect(spanOf(r.project, 'audio', 'vo')).toEqual({ start: 3, end: 7 });
  });
});

describe('主轨 ↔ 叠加轨', () => {
  it('主轨片段往上拖：变成叠加片段（起点 = 原位置 + 位移），主轨合拢、成片变短，转场去掉', () => {
    const base = sampleProject();
    base.video[1] = { ...base.video[1], transition: { type: 'fade', duration: 0.5 } };
    // 图片原来在 [4, 6)，有转场时提前开始；这里只看起点跟着位移走
    const start = layoutVideoTrack(base)[1].start;
    const r = applyDrag(base, { kind: 'video', id: 'img', mode: 'move' }, 1, null, -1);
    expect(r.project.video.map((c) => c.id)).toEqual(['a', 'b']);
    expect(r.project.overlays).toEqual([
      { id: 'img', type: 'image', src: 'media/logo.png', duration: 2, width: 512, height: 512, start: start + 1, track: 0 },
    ]);
    expect(r.selection).toEqual({ kind: 'overlay', id: 'img' });
    expect(projectDuration(r.project)).toBe(7);
    valid(r.project);
  });

  it('往上拖两行：放到第 1 条叠加轨的位置；那里空着但下面没有别的轨，收成第 0 轨', () => {
    const r = applyDrag(sampleProject(), { kind: 'video', id: 'img', mode: 'move' }, 0, null, -2);
    expect(tracks(r.project.overlays)).toEqual({ img: 0 });
  });

  it('主轨只剩一段时不能拖走（成片不能没有主轨）；左右拖仍是换位', () => {
    const one = { ...sampleProject(), video: sampleProject().video.slice(0, 1) };
    const r = applyDrag(one, { kind: 'video', id: 'a', mode: 'move' }, 0, null, -1);
    expect(r.project.video.map((c) => c.id)).toEqual(['a']);
    expect(r.project.overlays).toEqual([]);
    expect(r.selection).toEqual({ kind: 'video', id: 'a' });
  });

  it('叠加片段拖到主轨那一行：按中心位置插回主轨，去掉起点与轨道号', () => {
    // cut [1, 3) 中心 2 → 在 a（中心 2）之前？中心相等不算在左边 → 插在最前；右移 3 秒后中心 5，落在图片（中心 5）之前
    const r = applyDrag(withOverlays(), { kind: 'overlay', id: 'cut', mode: 'move' }, 3, null, 1);
    expect(r.project.video.map((c) => c.id)).toEqual(['a', 'cut', 'img', 'b']);
    expect(r.project.video[1]).not.toHaveProperty('start');
    expect(r.project.video[1]).not.toHaveProperty('track');
    expect(tracks(r.project.overlays)).toEqual({ logo: 0 });
    expect(r.selection).toEqual({ kind: 'video', id: 'cut' });
    valid(r.project);
  });
});

describe('叠加片段的拖动与裁剪', () => {
  it('左右拖改起点并吸附；往上拖轨号变大，落点被占就落到最近的空轨', () => {
    const base = withOverlays();
    const snap = { targets: snapTargets(base, { kind: 'overlay', id: 'cut' }, 0), threshold: 0.2 };
    // 右移 0.9：左边界 1.9 吸到 logo 的起点 2（右边界同时落在主轨接缝 4）
    const moved = applyDrag(base, { kind: 'overlay', id: 'cut', mode: 'move' }, 0.9, snap);
    expect(spanOf(moved.project, 'overlay', 'cut')).toEqual({ start: 2, end: 4 });
    expect(moved.snappedTo).toBe(2);
    // 上移一行到第 1 轨：与 logo [2, 5) 重叠 → 落到第 2 轨
    const up = applyDrag(base, { kind: 'overlay', id: 'cut', mode: 'move' }, 0, null, -1);
    expect(tracks(up.project.overlays)).toEqual({ logo: 0, cut: 1 });
    valid(up.project);
  });

  it('拖边：视频右边改出点、左边起点与入点一起移；图片改时长；都夹在素材与 0 以内', () => {
    const base = withOverlays();
    const end = applyDrag(base, { kind: 'overlay', id: 'cut', mode: 'end' }, 10, null).project.overlays[0];
    expect(end).toMatchObject({ inPoint: 1, outPoint: 6, start: 1 });
    // 左边最多左移 1 秒（入点到 0、起点到 0），右边界不动
    const start = applyDrag(base, { kind: 'overlay', id: 'cut', mode: 'start' }, -5, null).project.overlays[0];
    expect(start).toMatchObject({ inPoint: 0, outPoint: 3, start: 0 });
    const img = applyDrag(base, { kind: 'overlay', id: 'logo', mode: 'start' }, 1, null).project.overlays[1];
    expect(img).toMatchObject({ start: 3, duration: 2 });
    valid(applyDrag(base, { kind: 'overlay', id: 'logo', mode: 'end' }, -10, null).project);
  });

  it('拉长后压到同一条轨上的片段：被拖的那段换轨', () => {
    const base = withOverlays();
    base.overlays[1] = { ...base.overlays[1], start: 4, track: 0 };
    // cut [1, 3) 右边拉到 5，与 logo [4, 7) 重叠
    const r = applyDrag(base, { kind: 'overlay', id: 'cut', mode: 'end' }, 2, null);
    expect(tracks(r.project.overlays)).toEqual({ cut: 1, logo: 0 });
  });
});

describe('叠加片段的分割 / 复制 / 删除 / 导入', () => {
  const ids = (prefix: string) => `${prefix}-new`;

  it('分割：后半段起点接在分割点，视频的入点跟着切；图片按时长切', () => {
    const v = splitSelectionAt(withOverlays(), { kind: 'overlay', id: 'cut' }, 2.5, ids);
    expect(v?.selection).toEqual({ kind: 'overlay', id: 'overlay-new' });
    expect(v?.project.overlays.slice(0, 2)).toMatchObject([
      { id: 'cut', start: 1, inPoint: 1, outPoint: 2.5, track: 0 },
      { id: 'overlay-new', start: 2.5, inPoint: 2.5, outPoint: 3, track: 0 },
    ]);
    const i = splitSelectionAt(withOverlays(), { kind: 'overlay', id: 'logo' }, 3, ids);
    expect(i?.project.overlays.slice(1)).toMatchObject([
      { id: 'logo', start: 2, duration: 1 },
      { id: 'overlay-new', start: 3, duration: 2 },
    ]);
    if (v) valid(v.project);
    expect(splitSelectionAt(withOverlays(), { kind: 'overlay', id: 'cut' }, 1.01, ids)).toBeNull();
  });

  it('复制：副本接在原片段结束处；删除只删这一段', () => {
    const d = duplicateSelection(withOverlays(), { kind: 'overlay', id: 'cut' }, ids);
    expect(d?.project.overlays.map((c) => [c.id, c.start])).toEqual([['cut', 1], ['overlay-new', 3], ['logo', 2]]);
    expect(removeSelection(withOverlays(), { kind: 'overlay', id: 'cut' }).overlays.map((c) => c.id)).toEqual(['logo']);
  });

  it('导入到叠加轨：从给定时间起一个接一个；经文档编辑后与已有片段重叠的自动换轨', () => {
    const probes: VideoMediaProbe[] = [
      { path: 'media/imports/x.mp4', kind: 'video', duration: 2, width: 640, height: 360, hasAudio: true },
      { path: 'media/imports/y.png', kind: 'image', duration: null, width: 100, height: 100, hasAudio: false },
      { path: 'media/imports/z.mp3', kind: 'audio', duration: 9, width: null, height: null, hasAudio: true },
    ];
    let n = 0;
    const { project, skipped } = addImportedMedia(withOverlays(), probes, 'overlay', (p) => `${p}-${++n}`, 1.5);
    expect(skipped).toBe(1);
    expect(project.video).toHaveLength(3);
    expect(project.overlays.slice(2)).toMatchObject([
      { id: 'overlay-1', type: 'video', start: 1.5, inPoint: 0, outPoint: 2, track: 0 },
      { id: 'overlay-2', type: 'image', start: 3.5, duration: 3, track: 0 },
    ]);
    // 进文档：overlay-1 [1.5, 3.5) 与 cut [1, 3) 重叠 → 自动换到空着的轨
    const loaded = docReducer(initialDocState, { type: 'loaded', file: { path: 'p', project: withOverlays(), issues: [], mtimeMs: 1 } });
    const present = docReducer(loaded, { type: 'edit', project, at: 0 }).history?.present;
    expect(present && tracks(present.overlays)).toEqual({ cut: 0, logo: 1, 'overlay-1': 2, 'overlay-2': 0 });
    valid(present);
  });

  it('导入音频：和已有音频重叠时经文档编辑自动分到新的一条轨', () => {
    const probes: VideoMediaProbe[] = [{ path: 'media/imports/z.mp3', kind: 'audio', duration: 9, width: null, height: null, hasAudio: true }];
    const { project } = addImportedMedia(sampleProject(), probes, 'audio', () => 'audio-new');
    const loaded = docReducer(initialDocState, { type: 'loaded', file: { path: 'p', project: sampleProject(), issues: [], mtimeMs: 1 } });
    const present = docReducer(loaded, { type: 'edit', project, at: 0 }).history?.present;
    expect(present && tracks(present.audio)).toEqual({ bgm: 0, vo: 1, 'audio-new': 2 });
  });
});

describe('预览取层', () => {
  it('按叠放顺序给出这一刻要显示的叠加片段与素材内时间；成片结束后不显示', () => {
    const p = withOverlays();
    expect(overlayFramesAt(p, 0.5)).toEqual([]);
    expect(overlayFramesAt(p, 1.5).map((f) => [f.clip.id, f.sourceTime])).toEqual([['cut', 1.5]]);
    // 2.5 秒：低轨的 cut 在下、高轨的 logo 在上
    expect(overlayFramesAt(p, 2.5).map((f) => [f.clip.id, f.sourceTime])).toEqual([['cut', 2.5], ['logo', 0.5]]);
    expect(overlayFramesAt(p, 3).map((f) => f.clip.id)).toEqual(['logo']);
    // 成片 9 秒：之后（含末尾）不显示
    p.overlays[1] = { ...p.overlays[1], start: 8, track: 0 };
    expect(overlayFramesAt(p, 8.9).map((f) => f.clip.id)).toEqual(['logo']);
    expect(overlayFramesAt(p, 9)).toEqual([]);
  });
});
