import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assignTracks,
  describeLintIssue,
  lintProject,
  normalizeTracks,
  parseProject,
  projectFingerprint,
  reviewOutline,
  reviewTargets,
  trackCount,
  type VideoProject,
  VIDEO_PROJECT_VERSION,
} from './index';

const span = (track: number, start: number, end: number) => ({ track, start, end });

test('不重叠的片段留在原轨；首尾相接不算重叠', () => {
  assert.deepEqual(assignTracks([span(0, 0, 2), span(0, 2, 4), span(1, 1, 3)]), [0, 0, 1]);
});

test('同一条轨上重叠：先放的留下，后放的换到下一条空轨', () => {
  assert.deepEqual(assignTracks([span(0, 0, 5), span(0, 1, 3), span(0, 2, 4)]), [0, 1, 2]);
});

test('后面的轨也占着：往更大的轨号找，再往更小的找', () => {
  // 第三段想放第 1 轨，被占；第 2 轨空着
  assert.deepEqual(assignTracks([span(0, 0, 5), span(1, 0, 5), span(1, 1, 2)]), [0, 1, 2]);
  // 只有两条轨可用时：第 1 轨被占，回头找到第 0 轨（那里没有重叠）
  assert.deepEqual(assignTracks([span(0, 6, 8), span(1, 0, 5), span(1, 1, 2)], undefined, 2), [0, 1, 0]);
});

test('轨数用完都放不下：留在原轨（允许重叠，不丢片段）', () => {
  assert.deepEqual(assignTracks([span(0, 0, 5), span(1, 0, 5), span(1, 1, 2)], undefined, 2), [0, 1, 1]);
});

test('安放顺序可以指定：被拖的那段放最后，别的片段不动', () => {
  // 把第 0 段拖到第 1 轨、压在第 1 段上：按数组顺序会把第 1 段挤走，指定顺序后挪的是被拖的那段
  const spans = [span(1, 0, 3), span(1, 1, 4)];
  assert.deepEqual(assignTracks(spans), [0, 1]);
  assert.deepEqual(assignTracks(spans, [1, 0]), [1, 0]);
});

test('空出来的轨收掉：轨号压成连续的', () => {
  assert.deepEqual(assignTracks([span(3, 0, 1), span(5, 0, 1), span(3, 2, 3)]), [0, 1, 0]);
  assert.equal(trackCount([{ track: 0 }, { track: 2 }]), 3);
  assert.equal(trackCount([]), 0);
});

function project(): VideoProject {
  return {
    version: VIDEO_PROJECT_VERSION,
    name: '多轨',
    canvas: { width: 1280, height: 720, fps: 30 },
    video: [{ id: 'v1', type: 'video', src: 'a.mp4', sourceDuration: 10, inPoint: 0, outPoint: 10, volume: 1, width: 1280, height: 720 }],
    overlays: [
      { id: 'o1', type: 'image', src: 'logo.png', duration: 4, width: 512, height: 512, start: 1, track: 0 },
      { id: 'o2', type: 'video', src: 'b.mp4', sourceDuration: 5, inPoint: 1, outPoint: 4, volume: 1, width: 1280, height: 720, start: 2, track: 0 },
    ],
    audio: [
      { id: 'a1', src: 'bgm.mp3', role: 'music', track: 0, sourceDuration: 60, start: 0, inPoint: 0, outPoint: 10, volume: 1, fadeIn: 0, fadeOut: 0 },
      { id: 'a2', src: 'vo.mp3', role: 'voice', track: 0, sourceDuration: 5, start: 1, inPoint: 0, outPoint: 5, volume: 1, fadeIn: 0, fadeOut: 0 },
    ],
    subtitles: { style: 'bottom-outline', cues: [] },
  };
}

test('normalizeTracks：音频与叠加轨各自分开；已经规整时返回同一个对象', () => {
  const n = normalizeTracks(project());
  assert.deepEqual(n.audio.map((a) => a.track), [0, 1]);
  assert.deepEqual(n.overlays.map((o) => o.track), [0, 1]);
  assert.equal(normalizeTracks(n), n);
});

test('旧工程（没有 track / overlays 字段）：照常能读，重叠的音频自动分到两条轨', () => {
  const old = {
    version: 1,
    name: '旧',
    canvas: { width: 1280, height: 720 },
    video: [{ id: 'v1', type: 'video', src: 'a.mp4', sourceDuration: 10, inPoint: 0, outPoint: 10, width: 1280, height: 720 }],
    audio: [
      { id: 'a1', src: 'bgm.mp3', sourceDuration: 60, start: 0, inPoint: 0, outPoint: 10 },
      { id: 'a2', src: 'vo.mp3', sourceDuration: 5, start: 0, inPoint: 0, outPoint: 5 },
      { id: 'a3', src: 'sfx.mp3', sourceDuration: 2, start: 6, inPoint: 0, outPoint: 2 },
    ],
    subtitles: { cues: [] },
  };
  const p = parseProject(old);
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.deepEqual(p.project.overlays, []);
  // a3 与 a2 不重叠，但与 a1 重叠：换到第 1 轨、排在 a2 后面
  assert.deepEqual(p.project.audio.map((a) => a.track), [0, 1, 1]);
});

test('叠加片段的校验：出点不能超过素材时长；id 与主轨、音频不能重复', () => {
  const bad = project();
  bad.overlays = [
    { id: 'v1', type: 'video', src: 'b.mp4', sourceDuration: 5, inPoint: 1, outPoint: 9, volume: 1, width: 1280, height: 720, start: 0, track: 0 },
  ];
  const r = parseProject(bad);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.issues.join('\n'), /overlays\.0\.outPoint/);

  const dup = project();
  dup.overlays[0].id = 'a1';
  const r2 = parseProject(dup);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.match(r2.issues.join('\n'), /id 重复：a1/);
});

test('指纹：音频换轨不算改动；没有叠加片段时与旧工程一致，加了叠加片段才变', () => {
  const base = project();
  base.overlays = [];
  const legacy = { ...base, overlays: undefined, audio: base.audio.map(({ track: _t, ...rest }) => rest) };
  // 旧工程（没有 overlays / track 字段）解析后的指纹，与不带这些字段时算出来的一样
  const parsed = parseProject(JSON.parse(JSON.stringify(legacy)));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const fp = projectFingerprint(parsed.project);
  const moved = { ...parsed.project, audio: parsed.project.audio.map((a) => ({ ...a, track: a.track + 1 })) };
  assert.equal(projectFingerprint(moved), fp);
  assert.notEqual(projectFingerprint({ ...parsed.project, overlays: project().overlays }), fp);
});

test('规则检查：叠加片段超出成片；审片概要与时间命中带上叠加片段', () => {
  const p = project();
  p.overlays = [{ id: 'o1', type: 'image', src: 'logo.png', duration: 4, width: 512, height: 512, start: 8, track: 0 }];
  const issue = lintProject(p).find((i) => i.code === 'overlay_out_of_range');
  assert.deepEqual(issue?.target, { kind: 'overlay', id: 'o1' });
  assert.equal(issue?.value, 2);
  assert.match(describeLintIssue(issue ?? never()), /叠加片段 o1 超出成片（10s）2s/);
  assert.match(reviewOutline(p), /叠加轨.*\n- o1 图片 第 1 轨 8\.00s–12\.00s/);
  assert.deepEqual(reviewTargets(p, 9, 9.5).filter((t) => t.kind === 'overlay'), [{ kind: 'overlay', id: 'o1' }]);
});

function never(): never {
  throw new Error('没有找到预期的问题');
}
