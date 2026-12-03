import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyPatch,
  buildAgentCanvasContext,
  CANVAS_NODE_IO,
  CANVAS_STATE_MARKER,
  canConnectNodeTypes,
  clampNodeLabel,
  clipOrderTag,
  collectGenerationInputs,
  GEN_NODE_MEDIA,
  isCanvasBusy,
  isGenNodeType,
  NODE_LABEL_MAX,
  nodeLabelLength,
  resolveNodeIdIn,
  runLockFromEvent,
  type CanvasNodeDto,
  type CanvasState,
} from './index';

const node = (id: string, over: Partial<CanvasNodeDto> = {}): CanvasNodeDto => ({
  id,
  type: 'image_gen',
  x: 0,
  y: 0,
  version: 1,
  label: null,
  prompt: null,
  assetPath: null,
  mediaGenerationId: null,
  mediaChannel: null,
  mediaModel: null,
  mediaParams: null,
  mediaVersionId: null,
  mediaStatus: null,
  mediaMock: false,
  outputs: [],
  ...over,
});

test('applyPatch：生成节点的 update patch 不带 media JOIN，沿用旧的 outputs / 状态', () => {
  const done = node('a', {
    mediaVersionId: 'v1',
    mediaStatus: 'done',
    outputs: [{ type: 'image', content: 'v1' }],
  });
  const s: CanvasState = { nodes: [done], edges: [], revision: 3 };
  const next = applyPatch(s, { op: 'update_node', node: node('a', { label: '新' }), revision: 4 });
  assert.equal(next.revision, 4);
  assert.deepEqual(next.nodes[0].outputs, done.outputs);
  assert.equal(next.nodes[0].mediaStatus, 'done');
  assert.equal(next.nodes[0].label, '新');
});

test('applyPatch：删节点连带删边；reorder_inputs 按新顺序排入边；move 不改 revision', () => {
  const s: CanvasState = {
    nodes: [node('a'), node('b'), node('c', { type: 'video_concat' })],
    edges: [
      { id: 'e1', source: 'a', target: 'c' },
      { id: 'e2', source: 'b', target: 'c' },
    ],
    revision: 1,
  };
  const reordered = applyPatch(s, { op: 'reorder_inputs', nodeId: 'c', edgeIds: ['e2', 'e1'], revision: 2 });
  assert.deepEqual(reordered.edges.map((e) => e.id), ['e2', 'e1']);
  const removed = applyPatch(reordered, { op: 'remove_node', nodeId: 'a', revision: 3 });
  assert.deepEqual(removed.edges.map((e) => e.id), ['e2']);
  const moved = applyPatch(removed, { op: 'move_node', nodeId: 'b', x: 9, y: 9 });
  assert.equal(moved.revision, 3);
  assert.equal(moved.nodes.find((n) => n.id === 'b')?.x, 9);
});

test('连线规则与上游收集：在途上游算 pending，没产物也没在生成的算 missing', () => {
  assert.equal(canConnectNodeTypes('image_upload', 'image_gen'), true);
  assert.equal(canConnectNodeTypes('image_gen', 'image_upload'), false);
  const nodes = [
    node('up1', { type: 'image_upload', outputs: [{ type: 'image', content: 'v-up' }] }),
    node('gen', { mediaVersionId: 'v-gen', mediaStatus: 'generating' }),
    node('idle'),
    node('target', { type: 'video_gen' }),
  ];
  const edges = ['up1', 'gen', 'idle'].map((s) => ({ source: s, target: 'target' }));
  const r = collectGenerationInputs(nodes, edges, 'target');
  assert.deepEqual(r.referenceVersionIds, ['v-up', 'v-gen']);
  assert.equal(r.pendingInputs, 1);
  assert.deepEqual(r.missingInputs.map((n) => n.id), ['idle']);
});

test('注入文本：用短 id；圈定节点时只列圈定的与相邻连线；空画布给起始位置', () => {
  const nodes = [node('aaaaaa111111', { label: '镜1' }), node('bbbbbb222222', { label: '镜2' })];
  const edges = [{ id: 'e', source: 'aaaaaa111111', target: 'bbbbbb222222' }];
  const all = buildAgentCanvasContext({ nodes, edges, focusNodeIds: [] });
  assert.ok(all.startsWith(CANVAS_STATE_MARKER));
  assert.ok(all.includes('- 111111 [image_gen] "镜1"'));
  assert.ok(all.includes('- 111111 → 222222'));
  const focused = buildAgentCanvasContext({ nodes, edges, focusNodeIds: ['bbbbbb222222'] });
  assert.ok(!focused.includes('"镜1"'));
  assert.ok(focused.includes('- 111111 → 222222'));
  assert.ok(focused.includes('### 关注范围'));
  assert.ok(buildAgentCanvasContext({ nodes: [], edges: [], focusNodeIds: [] }).includes('从 (40, 40) 开始布局'));
  assert.equal(clipOrderTag(nodes, edges, 'bbbbbb222222'), ' <拼接顺序: 111111「镜1」>');
});

test('短 id 反解：完整 id 精确匹配，后缀唯一才认', () => {
  const ids = ['node00abc123', 'node00xyz456', 'node11xyz123'];
  assert.equal(resolveNodeIdIn(ids, 'node00abc123'), 'node00abc123');
  assert.equal(resolveNodeIdIn(ids, 'xyz456'), 'node00xyz456');
  assert.equal(resolveNodeIdIn(ids, '0xyz456'), 'node00xyz456');
  assert.equal(resolveNodeIdIn(ids, 'nope00'), null);
  // 后缀有歧义
  assert.equal(resolveNodeIdIn(['aaaaaa123456', 'bbbbbb123456'], '123456'), null);
});

test('短 id 反解：不足短 id 长度的残缺 id 一律不认，即使恰好唯一', () => {
  const ids = ['node00abc123', 'node00xyz456'];
  assert.equal(resolveNodeIdIn(ids, ''), null);
  assert.equal(resolveNodeIdIn(['node00abc123'], ''), null);
  assert.equal(resolveNodeIdIn(['node00abc123'], '3'), null);
  assert.equal(resolveNodeIdIn(ids, '456'), null);
  assert.equal(resolveNodeIdIn(ids, 'yz456'), null);
});

test('忙碌判定：服务端 agent 在跑，或 desktop 锁未过期', () => {
  const now = Date.parse('2026-11-20T00:00:00Z');
  const lock = (iso: string) => ({ holderId: 'h', label: null, expiresAt: iso });
  assert.equal(isCanvasBusy({ status: 'running', runLock: null }, now), true);
  assert.equal(isCanvasBusy({ status: 'idle', runLock: lock('2026-11-20T00:00:30Z') }, now), true);
  assert.equal(isCanvasBusy({ status: 'idle', runLock: lock('2026-11-19T23:59:59Z') }, now), false);
  assert.equal(isCanvasBusy({ status: 'idle', runLock: null }, now), false);
});

test('canvas_lock 事件解析：锁 / 释放（null）/ 形状不对（undefined，调用方忽略）', () => {
  const lock = { holderId: 'h', label: '对话', expiresAt: '2026-11-20T00:00:30Z' };
  assert.deepEqual(runLockFromEvent({ runLock: lock }), lock);
  assert.equal(runLockFromEvent({ runLock: null }), null);
  assert.equal(runLockFromEvent({ runLock: { holderId: 1 } }), undefined);
  assert.equal(runLockFromEvent('x'), undefined);
});

test('节点标题上限按码点计：emoji 不算两个；兜底标题截断不切断代理对', () => {
  const emoji = '😀'.repeat(NODE_LABEL_MAX);
  assert.equal(nodeLabelLength(emoji), NODE_LABEL_MAX);
  assert.equal(clampNodeLabel(emoji), emoji);
  const long = 'a'.repeat(250) + '😀';
  assert.equal(clampNodeLabel(long), 'a'.repeat(NODE_LABEL_MAX));
  const tail = 'a'.repeat(NODE_LABEL_MAX - 1) + '😀😀';
  assert.equal(clampNodeLabel(tail), 'a'.repeat(NODE_LABEL_MAX - 1) + '😀');
});

test('音频生成节点：收音频 / 图片、产出音频给生视频；update patch 不带 outputs 时沿用旧值', () => {
  assert.deepEqual(CANVAS_NODE_IO.audio_gen, { inputs: ['audio', 'image'], outputs: ['audio'] });
  assert.equal(canConnectNodeTypes('audio_gen', 'video_gen'), true);
  assert.equal(canConnectNodeTypes('image_gen', 'audio_gen'), true);
  assert.equal(canConnectNodeTypes('video_gen', 'audio_gen'), false);
  assert.equal(canConnectNodeTypes('audio_gen', 'video_concat'), false);
  assert.equal(isGenNodeType('audio_gen'), true);
  assert.equal(isGenNodeType('audio_upload'), false);
  assert.equal(GEN_NODE_MEDIA.audio_gen, 'audio');

  const done = node('a', {
    type: 'audio_gen',
    mediaVersionId: 'v-a',
    mediaStatus: 'done',
    outputs: [{ type: 'audio', content: 'v-a' }],
  });
  const state = { nodes: [done], edges: [], revision: 1 };
  // 改提示词的 patch 不带 media JOIN：outputs 不能被清空（否则下游生视频以为它还没出片）
  const patched = applyPatch(state, {
    op: 'update_node',
    node: node('a', { type: 'audio_gen', prompt: '新的旁白' }),
  });
  assert.deepEqual(patched.nodes[0].outputs, [{ type: 'audio', content: 'v-a' }]);
  assert.equal(patched.nodes[0].prompt, '新的旁白');

  // 生视频节点把它当音频参考收进来
  const video = node('v', { type: 'video_gen' });
  const r = collectGenerationInputs([done, video], [{ source: 'a', target: 'v' }], 'v');
  assert.deepEqual(r.referenceVersionIds, ['v-a']);
  assert.deepEqual(r.referenceCounts, { image: 0, video: 0, audio: 1 });
});
