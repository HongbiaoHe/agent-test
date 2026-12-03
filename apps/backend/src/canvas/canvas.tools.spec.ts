import { AIMessage } from '@langchain/core/messages';
import type { CanvasService } from './canvas.service';
import type { MediaService } from '../media/media.service';
import { createCanvasTools } from './canvas.tools';
import { shortNodeId } from './canvas.types';
import { BusinessException } from '../common/errors/business.exception';
import { ErrorCodes } from '../common/errors/error-code';

/**
 * add_node 的必填参数校验。
 *
 * 起因是实测里模型漏传了 type（只给了 label/text/x/y）：交给 zod 直接拒的话，
 * 报错会以一大坨带堆栈的异常进对话历史、废掉一整轮。改成 handler 里返回一句话之后，
 * 这里锁住两件事——漏传要有明确回话且**不建节点**，传了要照常建。
 */
describe('add_node 的 type 校验', () => {
  const applyOp = jest.fn();
  const tools = createCanvasTools(
    // cast-at-injection：只用到 applyOp，其余方法本用例不触达
    { applyOp } as unknown as CanvasService,
    {} as unknown as MediaService,
    { sessionId: 's1', userId: 'u1' },
  );
  const addNode = tools.find((t) => t.name === 'add_node');

  beforeEach(() => applyOp.mockReset());

  it('漏传 type：回一句能照做的话，且不落任何 op', async () => {
    const out = await addNode!.invoke({
      label: '分镜',
      text: '正文',
      x: 0,
      y: 0,
    });

    expect(applyOp).not.toHaveBeenCalled();
    const parsed = JSON.parse(out) as { error?: string };
    expect(parsed.error).toContain('type');
    // 取值范围要列出来，模型才知道补什么
    expect(parsed.error).toContain('video_concat');
  });

  it('传了 type：照常建节点', async () => {
    applyOp.mockResolvedValue({
      patch: { op: 'add_node', node: { id: 'cmtjabc123456' } },
      revision: 7,
    });

    const out = await addNode!.invoke({ type: 'image_gen', prompt: '正文' });

    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'add_node',
        type: 'image_gen',
        prompt: '正文',
      }),
    );
    expect(JSON.parse(out)).toMatchObject({ revision: 7 });
  });

  it('type 值非法：回一句话而不是抛异常（抛出去会把堆栈灌进对话历史、废掉一整轮）', async () => {
    // 越过 TS 的静态检查喂一个不存在的类型：这正是运行期要拦的那类输入
    const bad = { type: 'music_remix' } as unknown as { type: 'image_gen' };
    const out = await addNode!.invoke(bad);
    expect(applyOp).not.toHaveBeenCalled();
    const parsed = JSON.parse(out) as { error?: string };
    expect(parsed.error).toContain('music_remix');
    expect(parsed.error).toContain('video_concat');
  });

  /**
   * 老会话的 checkpoint 里存着模型当初 add_node type:"text" 的调用记录，续跑时它很可能
   * 照着自己的历史再发一次。这条锁住的是「回的话要能照做」——只说非法没用，得说清现在怎么办。
   */
  it('已下线的 text 类型：回一句能照做的指引，指向生成节点的 prompt', async () => {
    const retired = { type: 'text' } as unknown as { type: 'image_gen' };
    const out = await addNode!.invoke(retired);
    expect(applyOp).not.toHaveBeenCalled();
    const parsed = JSON.parse(out) as { error?: string };
    expect(parsed.error).toContain('prompt');
    expect(parsed.error).toContain('image_gen');
  });
});

/**
 * add_nodes：批量建节点只占一次工具调用。每项校验与 add_node 同一份逻辑（addOneNode），
 * 锁住：results 与传入同序一一对应、成功项回短 id；不合法 / 找不到附件 / 落库抛错只废掉自己那一项；空数组直接拒。
 */
describe('add_nodes 批量建节点', () => {
  const applyOp = jest.fn();
  const findUploadedAsset = jest.fn();
  const tools = createCanvasTools(
    // cast-at-injection：只用到 applyOp / findUploadedAsset
    { applyOp } as unknown as CanvasService,
    { findUploadedAsset } as unknown as MediaService,
    { sessionId: 's1', userId: 'u1' },
  );
  const addNodes = tools.find((t) => t.name === 'add_nodes');

  beforeEach(() => {
    applyOp.mockReset();
    findUploadedAsset.mockReset();
    let n = 0;
    applyOp.mockImplementation(() => {
      n++;
      return Promise.resolve({
        patch: { op: 'add_node', node: { id: `cmtjnode0000${n}abcde${n}` } },
        revision: 100 + n,
      });
    });
  });

  it('按顺序逐个建，results 同序带短 id', async () => {
    const out = await addNodes!.invoke({
      nodes: [
        { type: 'image_gen', label: '春', prompt: '春天', x: 0, y: 0 },
        { type: 'image_gen', label: '夏', prompt: '夏天', x: 320, y: 0 },
        { type: 'video_concat', label: '成片', x: 640, y: 0 },
      ],
    });

    expect(
      applyOp.mock.calls.map((c) => (c[2] as { label: string }).label),
    ).toEqual(['春', '夏', '成片']);
    expect(applyOp).toHaveBeenNthCalledWith(
      1,
      's1',
      'agent',
      expect.objectContaining({
        op: 'add_node',
        type: 'image_gen',
        prompt: '春天',
        x: 0,
        y: 0,
      }),
    );
    expect(JSON.parse(out)).toEqual({
      ok: true,
      created: 3,
      results: [
        { nodeId: shortNodeId('cmtjnode00001abcde1'), revision: 101 },
        { nodeId: shortNodeId('cmtjnode00002abcde2'), revision: 102 },
        { nodeId: shortNodeId('cmtjnode00003abcde3'), revision: 103 },
      ],
    });
  });

  it('某项不合法（漏 type / 非法 type）：该项回 error 不建，其余照常建、位置不错', async () => {
    const out = await addNodes!.invoke({
      nodes: [
        { type: 'image_gen', prompt: 'a' },
        { label: '漏了 type' },
        { type: 'music_remix' } as unknown as { type: 'image_gen' },
        { type: 'video_gen', prompt: 'b' },
      ],
    });

    expect(applyOp).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      created: number;
      results: { nodeId?: string; error?: string }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.created).toBe(2);
    expect(parsed.results).toHaveLength(4);
    expect(parsed.results[0].nodeId).toBeDefined();
    expect(parsed.results[1].error).toContain('type');
    expect(parsed.results[2].error).toContain('audio_gen');
    expect(parsed.results[3].nodeId).toBeDefined();
  });

  it('附件 versionId 找不到：该项回 error，其余照常', async () => {
    findUploadedAsset.mockResolvedValue(null);
    const out = await addNodes!.invoke({
      nodes: [
        { type: 'image_upload', versionId: 'v-nope' },
        { type: 'image_gen', prompt: 'a' },
      ],
    });
    expect(findUploadedAsset).toHaveBeenCalledWith('s1', 'u1', 'v-nope');
    expect(applyOp).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(out) as {
      results: { nodeId?: string; error?: string; versionId?: string }[];
    };
    expect(parsed.results[0]).toMatchObject({ versionId: 'v-nope' });
    expect(parsed.results[0].error).toContain('附件');
    expect(parsed.results[1].nodeId).toBeDefined();
  });

  it('某项落库抛错：回报这一项的错误，不中断后面的', async () => {
    applyOp.mockImplementationOnce(() =>
      Promise.reject(new Error('revision 冲突')),
    );
    const out = await addNodes!.invoke({
      nodes: [
        { type: 'image_gen', prompt: 'a' },
        { type: 'image_gen', prompt: 'b' },
      ],
    });
    expect(applyOp).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(out) as {
      ok: boolean;
      created: number;
      results: { nodeId?: string; error?: string }[];
    };
    expect(parsed).toMatchObject({ ok: false, created: 1 });
    expect(parsed.results[0]).toEqual({ error: 'revision 冲突' });
    expect(parsed.results[1].nodeId).toBeDefined();
  });

  it('空数组：schema 直接拒，不落库', async () => {
    await expect(addNodes!.invoke({ nodes: [] })).rejects.toThrow();
    expect(applyOp).not.toHaveBeenCalled();
  });

  it('add_node 单个调用的返回不变（与抽出 addOneNode 前一致）', async () => {
    const addNode = tools.find((t) => t.name === 'add_node');
    const out = await addNode!.invoke({ type: 'image_gen', prompt: 'x' });
    expect(JSON.parse(out)).toEqual({
      nodeId: shortNodeId('cmtjnode00001abcde1'),
      revision: 101,
    });
  });
});

/**
 * update_nodes：批量改/挪节点只占一次工具调用（并行 update_node 会让每个调用各带一份完整 state）。
 * 锁住：按顺序逐条落 update_node、只传给了的字段；找不到 / 落库失败的逐条回报且不拖累其余；空数组直接拒。
 */
describe('update_nodes 批量更新', () => {
  const applyOp = jest.fn();
  const resolveNodeId = jest.fn((_s: string, id: string) =>
    Promise.resolve(id === 'missing' ? null : `full-${id}`),
  );
  const tools = createCanvasTools(
    // cast-at-injection：只用到 applyOp / resolveNodeId
    { applyOp, resolveNodeId } as unknown as CanvasService,
    {} as unknown as MediaService,
    { sessionId: 's1', userId: 'u1' },
  );
  const updateNodes = tools.find((t) => t.name === 'update_nodes');

  beforeEach(() => {
    applyOp.mockReset();
    let rev = 10;
    applyOp.mockImplementation(() => Promise.resolve({ revision: ++rev }));
  });

  it('按顺序逐条落 update_node，只带给了的字段，回报最后的 revision', async () => {
    const out = await updateNodes!.invoke({
      updates: [
        { nodeId: 'a', x: 0, y: 100 },
        { nodeId: 'b', x: 300, y: 100 },
        { nodeId: 'c', label: '结尾', prompt: '日落' },
      ],
    });

    expect(applyOp.mock.calls).toEqual([
      [
        's1',
        'agent',
        {
          op: 'update_node',
          nodeId: 'full-a',
          label: undefined,
          prompt: undefined,
          x: 0,
          y: 100,
        },
      ],
      [
        's1',
        'agent',
        {
          op: 'update_node',
          nodeId: 'full-b',
          label: undefined,
          prompt: undefined,
          x: 300,
          y: 100,
        },
      ],
      [
        's1',
        'agent',
        {
          op: 'update_node',
          nodeId: 'full-c',
          label: '结尾',
          prompt: '日落',
          x: undefined,
          y: undefined,
        },
      ],
    ]);
    expect(JSON.parse(out)).toEqual({ ok: true, updated: 3, revision: 13 });
  });

  it('找不到的节点跳过并回报，其余照常落库', async () => {
    const out = await updateNodes!.invoke({
      updates: [
        { nodeId: 'a', x: 1 },
        { nodeId: 'missing', x: 2 },
        { nodeId: 'b', x: 3 },
      ],
    });

    expect(applyOp).toHaveBeenCalledTimes(2);
    expect(JSON.parse(out)).toEqual({
      ok: false,
      updated: 2,
      failed: [{ nodeId: 'missing', error: '节点不存在' }],
      revision: 12,
    });
  });

  it('某条落库抛错：回报这一条的错误，不中断后面的', async () => {
    applyOp
      .mockImplementationOnce(() => Promise.reject(new Error('revision 冲突')))
      .mockImplementationOnce(() => Promise.resolve({ revision: 20 }));

    const out = await updateNodes!.invoke({
      updates: [
        { nodeId: 'a', x: 1 },
        { nodeId: 'b', x: 2 },
      ],
    });

    expect(applyOp).toHaveBeenCalledTimes(2);
    expect(JSON.parse(out)).toEqual({
      ok: false,
      updated: 1,
      failed: [{ nodeId: 'a', error: 'revision 冲突' }],
      revision: 20,
    });
  });

  it('全部失败：不回 revision', async () => {
    const out = await updateNodes!.invoke({
      updates: [{ nodeId: 'missing', x: 1 }],
    });
    expect(applyOp).not.toHaveBeenCalled();
    expect(JSON.parse(out)).toEqual({
      ok: false,
      updated: 0,
      failed: [{ nodeId: 'missing', error: '节点不存在' }],
    });
  });

  it('空数组：schema 直接拒，不落库', async () => {
    await expect(updateNodes!.invoke({ updates: [] })).rejects.toThrow();
    expect(applyOp).not.toHaveBeenCalled();
  });

  it('同一节点出现两次：按顺序都落，后者生效', async () => {
    await updateNodes!.invoke({
      updates: [
        { nodeId: 'a', x: 1 },
        { nodeId: 'a', x: 2 },
      ],
    });
    expect(applyOp.mock.calls.map((c) => (c[2] as { x: number }).x)).toEqual([
      1, 2,
    ]);
  });
});

/**
 * generate_media_node 用**节点上选定的模型**。
 *
 * agent 不参与选模型（它只决定"什么时候生成"），所以这里锁住两件事：
 * 节点配了模型就照配的传下去，没配就把三个字段都留空、由 MediaService 回落默认模型。
 * 提示词取节点自己的 prompt、参考图取自上游 image_gen，与用户手动触发共用同一段逻辑，
 * 这两个用例同时覆盖它。
 */
/**
 * add_node 挂用户附件（versionId）：只认本画布本人已发出的上传版本，类型要与节点对得上；
 * 不对时回一句能照做的话（该用哪种节点 / versionId 从哪来），且不建节点。
 */
describe('add_node 挂附件', () => {
  const applyOp = jest.fn();
  const findUploadedAsset = jest.fn();
  const tools = createCanvasTools(
    // cast-at-injection：只用到 applyOp / findUploadedAsset
    { applyOp } as unknown as CanvasService,
    { findUploadedAsset } as unknown as MediaService,
    { sessionId: 's1', userId: 'u1' },
  );
  const addNode = tools.find((t) => t.name === 'add_node');

  beforeEach(() => {
    applyOp.mockReset();
    findUploadedAsset.mockReset();
  });

  it('类型对得上：建节点时挂上 generation，标题缺省用文件名', async () => {
    findUploadedAsset.mockResolvedValue({
      generationId: 'g-1',
      type: 'audio',
      filename: 'voice.mp3',
    });
    applyOp.mockResolvedValue({
      patch: { op: 'add_node', node: { id: 'cmtjabc123456' } },
      revision: 3,
    });

    await addNode!.invoke({ type: 'audio_upload', versionId: 'v-1' });

    expect(findUploadedAsset).toHaveBeenCalledWith('s1', 'u1', 'v-1');
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'add_node',
        type: 'audio_upload',
        mediaGenerationId: 'g-1',
        label: 'voice.mp3',
      }),
    );
  });

  it('附件类型与节点不符：指出该用哪种节点，不建节点', async () => {
    findUploadedAsset.mockResolvedValue({
      generationId: 'g-1',
      type: 'video',
      filename: 'clip.mp4',
    });
    const out = await addNode!.invoke({
      type: 'image_upload',
      versionId: 'v-1',
    });
    expect(applyOp).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error?: string }).error).toContain(
      'video_upload',
    );
  });

  it('找不到附件（别的画布 / 还没发出 / 编的 id）：不建节点', async () => {
    findUploadedAsset.mockResolvedValue(null);
    const out = await addNode!.invoke({
      type: 'image_upload',
      versionId: 'v-x',
    });
    expect(applyOp).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error?: string }).error).toContain('[附件]');
  });

  it('versionId 给了非上传节点：不建节点，也不去查附件', async () => {
    const out = await addNode!.invoke({ type: 'image_gen', versionId: 'v-1' });
    expect(applyOp).not.toHaveBeenCalled();
    expect(findUploadedAsset).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error?: string }).error).toContain(
      'image_upload',
    );
  });
});

describe('generate_media_node 的模型来源', () => {
  const refNode = {
    id: 'n-ref',
    type: 'image_gen',
    outputs: [{ type: 'image', content: 'ver-ref' }],
  };

  function harness(genNode: Record<string, unknown>) {
    const applyOp = jest.fn().mockResolvedValue({ revision: 1 });
    const createGeneration = jest
      .fn()
      .mockResolvedValue({ generationId: 'gen-1', versionId: 'ver-1' });
    const resolveNodeId = jest.fn().mockResolvedValue(genNode.id);
    const agentSnapshot = jest.fn().mockResolvedValue({
      nodes: [refNode, genNode],
      edges: [{ source: 'n-ref', target: genNode.id }],
    });
    const tools = createCanvasTools(
      // cast-at-injection：只用到这两个方法
      { applyOp, agentSnapshot, resolveNodeId } as unknown as CanvasService,
      { createGeneration } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return {
      tool: tools.find((t) => t.name === 'generate_media_node')!,
      createGeneration,
    };
  }

  it('节点配了模型 → 原样传给 MediaService', async () => {
    const { tool, createGeneration } = harness({
      id: 'n-gen',
      type: 'image_gen',
      prompt: '一只柯基',
      outputs: [],
      mediaChannel: 'google',
      mediaModel: 'nano-banana-2',
      mediaParams: { aspect_ratio: '16:9', resolution: '1K' },
    });

    await tool.invoke({ nodeId: 'n-gen' });

    expect(createGeneration).toHaveBeenCalledWith(
      's1',
      'u1',
      'image',
      '一只柯基',
      ['ver-ref'],
      {
        channel: 'google',
        model: 'nano-banana-2',
        params: { aspect_ratio: '16:9', resolution: '1K' },
      },
    );
  });

  it('节点没配模型 → 三个字段都留空，由 MediaService 回落默认模型', async () => {
    const { tool, createGeneration } = harness({
      id: 'n-gen',
      type: 'video_gen',
      prompt: '一只柯基',
      outputs: [],
      mediaChannel: null,
      mediaModel: null,
      mediaParams: null,
    });

    await tool.invoke({ nodeId: 'n-gen' });

    expect(createGeneration).toHaveBeenCalledWith(
      's1',
      'u1',
      'video',
      '一只柯基',
      ['ver-ref'],
      { channel: undefined, model: undefined, params: undefined },
    );
  });

  it('节点没写 prompt → 报错且不触发生成（提示词不再来自上游）', async () => {
    const { tool, createGeneration } = harness({
      id: 'n-gen',
      type: 'image_gen',
      prompt: '   ',
      outputs: [],
    });

    const out = await tool.invoke({ nodeId: 'n-gen' });

    expect(createGeneration).not.toHaveBeenCalled();
    const parsed = JSON.parse(out) as { error?: string };
    expect(parsed.error).toContain('prompt');
  });
});

/**
 * set_node_model：agent 给生成节点设模型 / 档位。校验交给 MediaService.prepareNodeConfig，
 * 这里锁住工具层的几件事——传进去的参考素材计数、不传 model 时沿用节点现有模型、
 * 合法才落 update_node、不合法回 issues 不落库、非生成节点直接拒。
 */
describe('set_node_model', () => {
  const upstream = [
    {
      id: 'n-img',
      type: 'image_upload',
      outputs: [{ type: 'image', content: 'v-img' }],
    },
    {
      id: 'n-aud',
      type: 'audio_upload',
      outputs: [{ type: 'audio', content: 'v-aud' }],
    },
  ];

  function harness(target: Record<string, unknown>) {
    const applyOp = jest.fn().mockResolvedValue({ revision: 9 });
    const prepareNodeConfig = jest.fn();
    const tools = createCanvasTools(
      // cast-at-injection：只用到这几个方法
      {
        applyOp,
        resolveNodeId: jest.fn().mockResolvedValue(target.id),
        agentSnapshot: jest.fn().mockResolvedValue({
          nodes: [...upstream, target],
          edges: upstream.map((n) => ({ source: n.id, target: target.id })),
        }),
      } as unknown as CanvasService,
      { prepareNodeConfig } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return {
      tool: tools.find((t) => t.name === 'set_node_model')!,
      applyOp,
      prepareNodeConfig,
    };
  }

  const videoNode = {
    id: 'n-vid',
    type: 'video_gen',
    outputs: [],
    mediaChannel: 'byteplus',
    mediaModel: 'seedance-1.5-pro',
    mediaParams: {},
  };

  it('合法：落 update_node 三个字段，并回报模型收不下的上游素材', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness(videoNode);
    prepareNodeConfig.mockResolvedValue({
      ok: true,
      config: {
        channel: 'byteplus',
        model: 'seedance-2',
        params: { aspect_ratio: '16:9' },
      },
      dropped: { image: 0, video: 0, audio: 1 },
    });

    const out = await tool.invoke({
      nodeId: 'n-vid',
      model: 'seedance 2.0',
      params: { aspect_ratio: '16:9' },
    });

    expect(prepareNodeConfig).toHaveBeenCalledWith('video', {
      model: 'seedance 2.0',
      channel: undefined,
      params: { aspect_ratio: '16:9' },
      referenceCounts: { image: 1, video: 0, audio: 1 },
    });
    expect(applyOp).toHaveBeenCalledWith('s1', 'agent', {
      op: 'update_node',
      nodeId: 'n-vid',
      mediaChannel: 'byteplus',
      mediaModel: 'seedance-2',
      mediaParams: { aspect_ratio: '16:9' },
    });
    expect(JSON.parse(out)).toMatchObject({
      ok: true,
      model: 'seedance-2',
      droppedInputs: { audio: 1 },
    });
  });

  it('不传 model：沿用节点现有模型与渠道，只改档位', async () => {
    const { tool, prepareNodeConfig } = harness(videoNode);
    prepareNodeConfig.mockResolvedValue({ ok: false, issues: [] });

    await tool.invoke({ nodeId: 'n-vid', params: { aspect_ratio: '9:16' } });

    expect(prepareNodeConfig).toHaveBeenCalledWith(
      'video',
      expect.objectContaining({
        model: 'seedance-1.5-pro',
        channel: 'byteplus',
      }),
    );
  });

  it('不合法：回 issues，不落库', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness(videoNode);
    prepareNodeConfig.mockResolvedValue({
      ok: false,
      issues: [{ field: 'params.aspect_ratio', value: '4:3', message: 'x' }],
    });

    const out = await tool.invoke({
      nodeId: 'n-vid',
      params: { aspect_ratio: '4:3' },
    });

    expect(applyOp).not.toHaveBeenCalled();
    expect(JSON.parse(out)).toMatchObject({ error: 'invalid_params' });
  });

  it('不是生成节点：直接拒，不去校验', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness({
      id: 'n-cat',
      type: 'video_concat',
      outputs: [],
    });

    const out = await tool.invoke({ nodeId: 'n-cat', model: 'seedance-2' });

    expect(prepareNodeConfig).not.toHaveBeenCalled();
    expect(applyOp).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error?: string }).error).toContain(
      'image_gen',
    );
  });
});

/**
 * add_node 建生成节点时就定模型与档位：校验同 set_node_model（参考素材按 0 算，节点刚建还没入边），
 * 合法才建、并把三个字段随 add_node 一起落；不合法一个节点都不建。
 */
describe('音频生成节点（audio_gen）', () => {
  it('建节点时定音频模型与音色：按 audio 校验，音色等音频档位不被丢掉', async () => {
    const applyOp = jest.fn().mockResolvedValue({
      patch: { op: 'add_node', node: { id: 'cmtjabc123456' } },
      revision: 4,
    });
    const prepareNodeConfig = jest.fn().mockResolvedValue({
      ok: true,
      config: {
        channel: 'minimax',
        model: 'minimax-speech-2.8-hd',
        params: { voice_id: 'Calm_Woman', speed: '1.1' },
      },
      dropped: { image: 0, video: 0, audio: 0 },
    });
    const tools = createCanvasTools(
      { applyOp } as unknown as CanvasService,
      { prepareNodeConfig } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    const out = await tools
      .find((t) => t.name === 'add_node')!
      .invoke({
        type: 'audio_gen',
        label: '旁白',
        prompt: '清晨，城市慢慢醒来。',
        model: 'minimax-speech-2.8-hd',
        params: { voice_id: 'Calm_Woman', speed: '1.1' },
      });

    // voice_id / speed 是音频维度：工具 schema 里没声明的话会在进 handler 之前被 zod 去掉
    expect(prepareNodeConfig).toHaveBeenCalledWith('audio', {
      model: 'minimax-speech-2.8-hd',
      channel: undefined,
      params: { voice_id: 'Calm_Woman', speed: '1.1' },
      referenceCounts: { image: 0, video: 0, audio: 0 },
    });
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'add_node',
        type: 'audio_gen',
        prompt: '清晨，城市慢慢醒来。',
        mediaModel: 'minimax-speech-2.8-hd',
        mediaParams: { voice_id: 'Calm_Woman', speed: '1.1' },
      }),
    );
    expect(JSON.parse(out)).toMatchObject({ revision: 4 });
  });

  function generateHarness(nodes: Record<string, unknown>[], edges: unknown[]) {
    const applyOp = jest.fn().mockResolvedValue({ revision: 1 });
    const createGeneration = jest
      .fn()
      .mockResolvedValue({ generationId: 'gen-a', versionId: 'ver-a' });
    const prepareNodeConfig = jest.fn();
    const tools = createCanvasTools(
      {
        applyOp,
        agentSnapshot: jest.fn().mockResolvedValue({ nodes, edges }),
        resolveNodeId: jest.fn().mockResolvedValue('n-audio'),
      } as unknown as CanvasService,
      { createGeneration, prepareNodeConfig } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return { tools, applyOp, createGeneration, prepareNodeConfig };
  }
  const audioNode = {
    id: 'n-audio',
    type: 'audio_gen',
    prompt: '清晨，城市慢慢醒来。',
    outputs: [],
    mediaChannel: 'byteplus',
    mediaModel: 'seed-audio-1.0',
    mediaParams: { speech_rate: '0' },
  };

  it('触发生成：按 audio 类型提交，提示词取节点自己的，参考取入边的音频', async () => {
    const voiceRef = {
      id: 'n-voice',
      type: 'audio_upload',
      outputs: [{ type: 'audio', content: 'ver-voice' }],
    };
    const { tools, applyOp, createGeneration } = generateHarness(
      [voiceRef, audioNode],
      [{ source: 'n-voice', target: 'n-audio' }],
    );
    const out = await tools
      .find((t) => t.name === 'generate_media_node')!
      .invoke({ nodeId: 'n-audio' });

    expect(createGeneration).toHaveBeenCalledWith(
      's1',
      'u1',
      'audio',
      '清晨，城市慢慢醒来。',
      ['ver-voice'],
      {
        channel: 'byteplus',
        model: 'seed-audio-1.0',
        params: { speech_rate: '0' },
      },
    );
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'update_node',
        mediaGenerationId: 'gen-a',
      }),
    );
    expect(JSON.parse(out)).toMatchObject({ generationId: 'gen-a' });
  });

  it('给已有音频节点换音色：按 audio 校验，上游参考数取自入边', async () => {
    const voiceRef = {
      id: 'n-voice',
      type: 'audio_upload',
      outputs: [{ type: 'audio', content: 'ver-voice' }],
    };
    const { tools, applyOp, prepareNodeConfig } = generateHarness(
      [voiceRef, audioNode],
      [{ source: 'n-voice', target: 'n-audio' }],
    );
    prepareNodeConfig.mockResolvedValue({
      ok: true,
      config: {
        channel: 'byteplus',
        model: 'seed-audio-1.0',
        params: { speech_rate: '20' },
      },
      dropped: { image: 0, video: 0, audio: 0 },
    });
    await tools
      .find((t) => t.name === 'set_node_model')!
      .invoke({ nodeId: 'n-audio', params: { speech_rate: '20' } });

    expect(prepareNodeConfig).toHaveBeenCalledWith(
      'audio',
      expect.objectContaining({
        model: 'seed-audio-1.0',
        params: { speech_rate: '20' },
        referenceCounts: { image: 0, video: 0, audio: 1 },
      }),
    );
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'update_node',
        mediaParams: { speech_rate: '20' },
      }),
    );
  });

  it('模型目录：list_media_models 可以查 audio', async () => {
    const agentModelCatalog = jest.fn().mockResolvedValue({ models: [] });
    const tools = createCanvasTools(
      {} as unknown as CanvasService,
      { agentModelCatalog } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    await tools
      .find((t) => t.name === 'list_media_models')!
      .invoke({ type: 'audio' });
    expect(agentModelCatalog).toHaveBeenCalledWith('audio', 'u1');
  });
});

describe('add_node 建时定模型', () => {
  function harness() {
    const applyOp = jest.fn().mockResolvedValue({
      patch: { op: 'add_node', node: { id: 'cmtjabc123456' } },
      revision: 4,
    });
    const prepareNodeConfig = jest.fn();
    const tools = createCanvasTools(
      // cast-at-injection：只用到这两个方法
      { applyOp } as unknown as CanvasService,
      { prepareNodeConfig } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return {
      tool: tools.find((t) => t.name === 'add_node')!,
      applyOp,
      prepareNodeConfig,
    };
  }

  it('合法：模型与档位随 add_node 一起落，返回值里带上最终档位', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness();
    prepareNodeConfig.mockResolvedValue({
      ok: true,
      config: {
        channel: 'byteplus',
        model: 'seedance-2',
        params: { aspect_ratio: '9:16', duration: '5', resolution: '720p' },
      },
      dropped: { image: 0, video: 0, audio: 0 },
    });

    const out = await tool.invoke({
      type: 'video_gen',
      prompt: '镜头 1',
      model: 'Seedance 2.0',
      params: { aspect_ratio: '9:16', duration: '5', resolution: '720p' },
    });

    expect(prepareNodeConfig).toHaveBeenCalledWith('video', {
      model: 'Seedance 2.0',
      channel: undefined,
      params: { aspect_ratio: '9:16', duration: '5', resolution: '720p' },
      referenceCounts: { image: 0, video: 0, audio: 0 },
    });
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        op: 'add_node',
        type: 'video_gen',
        mediaChannel: 'byteplus',
        mediaModel: 'seedance-2',
        mediaParams: {
          aspect_ratio: '9:16',
          duration: '5',
          resolution: '720p',
        },
      }),
    );
    expect(JSON.parse(out)).toMatchObject({
      model: 'seedance-2',
      params: { aspect_ratio: '9:16' },
    });
  });

  it('不合法：回 issues，节点不建', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness();
    prepareNodeConfig.mockResolvedValue({
      ok: false,
      issues: [{ field: 'params.aspect_ratio', value: '2:1', message: 'x' }],
    });

    const out = await tool.invoke({
      type: 'video_gen',
      params: { aspect_ratio: '2:1' },
    });

    expect(applyOp).not.toHaveBeenCalled();
    expect(JSON.parse(out)).toMatchObject({ error: 'invalid_params' });
  });

  it('非生成节点带 model：拒绝，不校验也不建', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness();

    const out = await tool.invoke({
      type: 'video_concat',
      model: 'seedance-2',
    });

    expect(prepareNodeConfig).not.toHaveBeenCalled();
    expect(applyOp).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error?: string }).error).toContain(
      'image_gen',
    );
  });

  it('不带 model / params：照旧建节点，不去校验', async () => {
    const { tool, applyOp, prepareNodeConfig } = harness();

    await tool.invoke({ type: 'image_gen', prompt: 'x' });

    expect(prepareNodeConfig).not.toHaveBeenCalled();
    expect(applyOp).toHaveBeenCalledWith(
      's1',
      'agent',
      expect.objectContaining({
        mediaModel: undefined,
        mediaParams: undefined,
      }),
    );
  });
});

/**
 * generate_media_node × 测试模式：画布没开 Mock 时，上游是模拟产物要先点名拦下（不触发生成）；
 * 开着 Mock 则照常交给 MediaService（它按触发时的开关记 mock）。业务拒绝回一句话，不抛异常。
 */
describe('generate_media_node 与测试模式', () => {
  const upstream = {
    id: 'cmup000kfmock1',
    type: 'image_gen',
    label: '关键帧1',
    mediaMock: true,
    outputs: [{ type: 'image', content: 'v-up' }],
  };
  const target = {
    id: 'cmvid00target',
    type: 'video_gen',
    prompt: '镜头 1',
    outputs: [],
    mediaChannel: null,
    mediaModel: null,
    mediaParams: null,
  };

  function harness(mockMedia: boolean) {
    const applyOp = jest.fn().mockResolvedValue({ revision: 1 });
    const createGeneration = jest
      .fn()
      .mockResolvedValue({ generationId: 'g-1', versionId: 'v-1' });
    const tools = createCanvasTools(
      // cast-at-injection：只用到这几个方法
      {
        applyOp,
        resolveNodeId: jest.fn().mockResolvedValue(target.id),
        agentSnapshot: jest.fn().mockResolvedValue({
          mockMedia,
          nodes: [upstream, target],
          edges: [{ source: upstream.id, target: target.id }],
        }),
      } as unknown as CanvasService,
      { createGeneration } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return {
      tool: tools.find((t) => t.name === 'generate_media_node')!,
      createGeneration,
      applyOp,
    };
  }

  it('没开 Mock、上游是模拟产物：点名上游并拒绝，不触发生成', async () => {
    const { tool, createGeneration, applyOp } = harness(false);
    const out = await tool.invoke({ nodeId: target.id });
    expect(createGeneration).not.toHaveBeenCalled();
    expect(applyOp).not.toHaveBeenCalled();
    const { error } = JSON.parse(out) as { error: string };
    expect(error).toContain('关键帧1');
    expect(error).toContain('mock1');
  });

  it('开着 Mock：照常触发（是否模拟由 MediaService 按触发时的开关定）', async () => {
    const { tool, createGeneration } = harness(true);
    await tool.invoke({ nodeId: target.id });
    expect(createGeneration).toHaveBeenCalled();
  });

  it('业务拒绝（如环境禁用了测试模式）：回一句话而不是抛异常', async () => {
    const { tool, createGeneration } = harness(true);
    createGeneration.mockRejectedValue(
      new BusinessException(ErrorCodes.CANVAS_MOCK_DISABLED),
    );
    const out = await tool.invoke({ nodeId: target.id });
    expect(JSON.parse(out)).toMatchObject({
      error: { code: ErrorCodes.CANVAS_MOCK_DISABLED.code },
    });
  });
});

/**
 * 上游依赖：画布上一口气触发整条链时，在途（排队 / 生成中）的上游带上它的版本让下游等，
 * 没触发过的上游直接拒绝——否则下游会少带一路参考就开跑（Mock 验收里实际撞到过）。
 */
describe('generate_media_node / merge_video_node 的上游依赖', () => {
  const inFlight = {
    id: 'cmimg00flight',
    type: 'image_gen',
    label: '关键帧',
    mediaMock: false,
    mediaVersionId: 'v-flight',
    mediaStatus: 'generating',
    outputs: [],
  };
  const never = {
    id: 'cmimg000never',
    type: 'image_gen',
    label: '没触发',
    mediaMock: false,
    mediaVersionId: null,
    mediaStatus: null,
    outputs: [],
  };
  const videoGen = {
    id: 'cmvid00target',
    type: 'video_gen',
    prompt: '镜头 1',
    outputs: [],
    mediaChannel: null,
    mediaModel: null,
    mediaParams: null,
  };
  const clipDone = {
    id: 'cmclip00done1',
    type: 'video_gen',
    label: '片段1',
    mediaMock: false,
    mediaVersionId: 'v-c1',
    mediaStatus: 'done',
    outputs: [{ type: 'video', content: 'v-c1' }],
  };
  const clipQueued = {
    id: 'cmclip0queue2',
    type: 'video_gen',
    label: '片段2',
    mediaMock: false,
    mediaVersionId: 'v-c2',
    mediaStatus: 'queued',
    outputs: [],
  };
  const clipNever = {
    ...never,
    id: 'cmclip0never3',
    type: 'video_gen',
    label: '片段3',
  };
  const concat = { id: 'cmconcat00tgt', type: 'video_concat', outputs: [] };

  function harness(
    nodes: Record<string, unknown>[],
    edges: { source: string; target: string }[],
    targetId: string,
  ) {
    const applyOp = jest.fn().mockResolvedValue({ revision: 1 });
    const createGeneration = jest
      .fn()
      .mockResolvedValue({ generationId: 'g-1', versionId: 'v-1' });
    const createConcat = jest
      .fn()
      .mockResolvedValue({ generationId: 'g-2', versionId: 'v-2' });
    const tools = createCanvasTools(
      // cast-at-injection：只用到这几个方法
      {
        applyOp,
        resolveNodeId: jest.fn().mockResolvedValue(targetId),
        agentSnapshot: jest
          .fn()
          .mockResolvedValue({ mockMedia: false, nodes, edges }),
      } as unknown as CanvasService,
      { createGeneration, createConcat } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    return {
      generate: tools.find((t) => t.name === 'generate_media_node')!,
      merge: tools.find((t) => t.name === 'merge_video_node')!,
      createGeneration,
      createConcat,
      applyOp,
    };
  }

  it('上游在生成中：带上它的版本照常触发，并回报 pendingInputs', async () => {
    const h = harness(
      [inFlight, videoGen],
      [{ source: inFlight.id, target: videoGen.id }],
      videoGen.id,
    );
    const out = await h.generate.invoke({ nodeId: videoGen.id });
    expect(h.createGeneration).toHaveBeenCalledWith(
      's1',
      'u1',
      'video',
      '镜头 1',
      ['v-flight'],
      expect.anything(),
    );
    expect(JSON.parse(out)).toMatchObject({ references: 1, pendingInputs: 1 });
  });

  it('上游没触发过：点名拒绝，不触发也不落 op', async () => {
    const h = harness(
      [inFlight, never, videoGen],
      [
        { source: inFlight.id, target: videoGen.id },
        { source: never.id, target: videoGen.id },
      ],
      videoGen.id,
    );
    const out = await h.generate.invoke({ nodeId: videoGen.id });
    expect(h.createGeneration).not.toHaveBeenCalled();
    expect(h.applyOp).not.toHaveBeenCalled();
    const { error } = JSON.parse(out) as { error: string };
    expect(error).toContain('没触发');
    expect(error).toContain('0never');
  });

  it('拼接：已完成 + 排队中的片段按入边顺序提交，回报 pendingClips', async () => {
    const h = harness(
      [clipQueued, clipDone, concat],
      [
        { source: clipQueued.id, target: concat.id },
        { source: clipDone.id, target: concat.id },
      ],
      concat.id,
    );
    const out = await h.merge.invoke({ nodeId: concat.id });
    expect(h.createConcat).toHaveBeenCalledWith('s1', 'u1', ['v-c2', 'v-c1']);
    expect(JSON.parse(out)).toMatchObject({ clips: 2, pendingClips: 1 });
  });

  it('拼接：有片段没触发过 → 点名拒绝，不拼', async () => {
    const h = harness(
      [clipDone, clipQueued, clipNever, concat],
      [
        { source: clipDone.id, target: concat.id },
        { source: clipQueued.id, target: concat.id },
        { source: clipNever.id, target: concat.id },
      ],
      concat.id,
    );
    const out = await h.merge.invoke({ nodeId: concat.id });
    expect(h.createConcat).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { error: string }).error).toContain('片段3');
  });
});

/**
 * 同一条 AI 消息里一起触发（「全部触发」一步发出）：调用是并行跑的，下游可能先跑到。
 * 下游要先等同批的直接上游挂上新版本，再收集参考——否则没生成过的上游被当成缺失拒掉，
 * 生成过的会拿上一版当参考。
 */
describe('同一批触发按依赖顺序落地', () => {
  type FakeNode = {
    id: string;
    type: string;
    label: string;
    prompt?: string;
    mediaMock: boolean;
    mediaVersionId: string | null;
    mediaStatus: string | null;
    outputs: { type: string; content: string }[];
    mediaChannel: null;
    mediaModel: null;
    mediaParams: null;
  };
  const make = (
    id: string,
    type: string,
    media: Pick<FakeNode, 'mediaVersionId' | 'mediaStatus' | 'outputs'>,
  ): FakeNode => ({
    id,
    type,
    label: id,
    prompt: `${id} 提示词`,
    mediaMock: false,
    mediaChannel: null,
    mediaModel: null,
    mediaParams: null,
    ...media,
  });

  function harness(upstreamMedia: Parameters<typeof make>[2]) {
    const nodes = [
      make('cmimgupstream', 'image_gen', upstreamMedia),
      make('cmviddownstrm', 'video_gen', {
        mediaVersionId: null,
        mediaStatus: null,
        outputs: [],
      }),
    ];
    const edges = [{ source: 'cmimgupstream', target: 'cmviddownstrm' }];
    let seq = 0;
    const createGeneration = jest.fn((..._args: unknown[]) => {
      seq++;
      return Promise.resolve({
        generationId: `g-${seq}`,
        versionId: `v-new-${seq}`,
      });
    });
    // update_node 挂上新 generation：节点换成新版本、排队中（快照 JOIN 的效果）
    const applyOp = jest.fn(
      (
        _s: string,
        _a: string,
        op: { nodeId: string; mediaGenerationId: string },
      ) => {
        const n = nodes.find((x) => x.id === op.nodeId)!;
        n.mediaVersionId = op.mediaGenerationId.replace('g-', 'v-new-');
        n.mediaStatus = 'queued';
        n.outputs = [];
        return Promise.resolve({ revision: 1 });
      },
    );
    const tools = createCanvasTools(
      // cast-at-injection：只用到这几个方法
      {
        applyOp,
        resolveNodeId: jest.fn((_s: string, id: string) => Promise.resolve(id)),
        agentSnapshot: jest.fn(() =>
          Promise.resolve({
            mockMedia: false,
            nodes: nodes.map((n) => ({ ...n, outputs: [...n.outputs] })),
            edges,
          }),
        ),
      } as unknown as CanvasService,
      { createGeneration } as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    const generate = tools.find((t) => t.name === 'generate_media_node')!;
    // ToolNode 传给工具的 config.state：最后一条是发起这批调用的 AI 消息
    const batchConfig = {
      state: {
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'c-up',
                name: 'generate_media_node',
                args: { nodeId: 'cmimgupstream' },
              },
              {
                id: 'c-down',
                name: 'generate_media_node',
                args: { nodeId: 'cmviddownstrm' },
              },
            ],
          }),
        ],
      },
    };
    const call = (nodeId: string) =>
      generate
        .invoke(
          { nodeId },
          {
            ...batchConfig,
            toolCall: {
              id: `c-${nodeId}`,
              name: 'generate_media_node',
              args: { nodeId },
            },
          },
        )
        // 带 toolCall 调用时工具回 ToolMessage（与 ToolNode 里一致）
        .then((msg) => JSON.parse(msg.text) as Record<string, unknown>);
    return { call, createGeneration };
  }

  it('上游没生成过：下游先跑也会等上游挂上新版本，再带它的版本触发', async () => {
    const h = harness({ mediaVersionId: null, mediaStatus: null, outputs: [] });
    const down = h.call('cmviddownstrm');
    await new Promise((r) => setTimeout(r, 20)); // 下游先跑到、在等
    const up = h.call('cmimgupstream');
    const [d, u] = await Promise.all([down, up]);

    expect(u).toMatchObject({ status: 'queued' });
    expect(d).toMatchObject({
      status: 'queued',
      references: 1,
      pendingInputs: 1,
    });
    // 上游先落库，下游引用的是上游这次的新版本
    expect(h.createGeneration.mock.calls.map((c) => c[3])).toEqual([
      'cmimgupstream 提示词',
      'cmviddownstrm 提示词',
    ]);
    expect(h.createGeneration.mock.calls[1][4]).toEqual(['v-new-1']);
  });

  it('上游生成过（全部重新生成）：下游不会拿到上一版', async () => {
    const h = harness({
      mediaVersionId: 'v-old',
      mediaStatus: 'done',
      outputs: [{ type: 'image', content: 'v-old' }],
    });
    const down = h.call('cmviddownstrm');
    await new Promise((r) => setTimeout(r, 20));
    await Promise.all([down, h.call('cmimgupstream')]);

    expect(h.createGeneration.mock.calls[1][4]).toEqual(['v-new-1']);
  });
});

/**
 * 拼接顺序：入边顺序就是成片顺序。同一步里并发的连线要按调用先后落库；
 * 拼接可以声明 order 先重排再拼；set_clip_order 只改顺序。
 */
describe('拼接顺序', () => {
  it('同一步里连向同一节点的连线：后发先到也按调用顺序落库', async () => {
    const landedOrder: string[] = [];
    const applyOp = jest.fn(
      (_s: string, _a: string, op: { source: string }) => {
        landedOrder.push(op.source);
        return Promise.resolve({
          revision: landedOrder.length,
          patch: { op: 'add_edge', edge: { id: `e-${op.source}` } },
        });
      },
    );
    const tools = createCanvasTools(
      // cast-at-injection：只用到这两个方法
      {
        applyOp,
        resolveNodeId: jest.fn((_s: string, id: string) => Promise.resolve(id)),
      } as unknown as CanvasService,
      {} as unknown as MediaService,
      { sessionId: 's1', userId: 'u1' },
    );
    const connect = tools.find((t) => t.name === 'connect_nodes')!;
    const calls = ['v1', 'v2', 'v3'].map((src) => ({
      id: `c-${src}`,
      name: 'connect_nodes',
      args: { sourceId: src, targetId: 'concat' },
    }));
    const state = {
      messages: [new AIMessage({ content: '', tool_calls: calls })],
    };
    const invoke = (i: number) =>
      connect.invoke(calls[i].args, {
        state,
        toolCall: { ...calls[i], type: 'tool_call' as const },
      });

    // 倒着发起：v3 最先跑到、v1 最后
    await Promise.all([invoke(2), invoke(1), invoke(0)]);

    expect(landedOrder).toEqual(['v1', 'v2', 'v3']);
  });

  describe('merge_video_node 的 order / set_clip_order', () => {
    const node = (id: string, type: string, label: string, done = true) => ({
      id,
      type,
      label,
      mediaMock: false,
      mediaVersionId: done ? `ver-${id}` : null,
      mediaStatus: done ? 'done' : null,
      outputs: done ? [{ type: 'video', content: `ver-${id}` }] : [],
    });

    function harness() {
      const nodes = [
        node('cmshot0000001', 'video_gen', '镜1'),
        node('cmshot0000002', 'video_gen', '镜2'),
        node('cmshot0000003', 'video_gen', '镜3'),
        node('cmconcat00001', 'video_concat', '成片', false),
      ];
      // 现状：镜2、镜3、镜1
      let edges = ['cmshot0000002', 'cmshot0000003', 'cmshot0000001'].map(
        (source) => ({ source, target: 'cmconcat00001' }),
      );
      const applyOp = jest.fn(
        (_s: string, _a: string, op: { op: string; sourceIds?: string[] }) => {
          if (op.op === 'reorder_inputs' && op.sourceIds) {
            const listed = op.sourceIds;
            edges = [
              ...listed.map((source) => ({ source, target: 'cmconcat00001' })),
              ...edges.filter((e) => !listed.includes(e.source)),
            ];
          }
          return Promise.resolve({ revision: 1, patch: { op: op.op } });
        },
      );
      const createConcat = jest
        .fn()
        .mockResolvedValue({ generationId: 'g-1', versionId: 'v-1' });
      const tools = createCanvasTools(
        // cast-at-injection：只用到这几个方法
        {
          applyOp,
          resolveNodeId: jest.fn((_s: string, id: string) =>
            Promise.resolve(nodes.find((n) => n.id.endsWith(id))?.id ?? null),
          ),
          agentSnapshot: jest.fn(() =>
            Promise.resolve({ mockMedia: false, nodes, edges: [...edges] }),
          ),
        } as unknown as CanvasService,
        { createConcat } as unknown as MediaService,
        { sessionId: 's1', userId: 'u1' },
      );
      return {
        merge: tools.find((t) => t.name === 'merge_video_node')!,
        setOrder: tools.find((t) => t.name === 'set_clip_order')!,
        createConcat,
        applyOp,
      };
    }
    const parse = (out: unknown) =>
      JSON.parse(String(out)) as Record<string, unknown>;

    it('带 order：先按叙事顺序重排再拼，返回实际顺序', async () => {
      const h = harness();
      const out = parse(
        await h.merge.invoke({
          nodeId: 'cmconcat00001',
          order: ['0000001', '0000002', '0000003'],
        }),
      );
      expect(h.createConcat).toHaveBeenCalledWith('s1', 'u1', [
        'ver-cmshot0000001',
        'ver-cmshot0000002',
        'ver-cmshot0000003',
      ]);
      expect(out.order).toEqual([
        '000001「镜1」',
        '000002「镜2」',
        '000003「镜3」',
      ]);
    });

    it('不带 order：按现有入边顺序拼，返回值让模型能核对', async () => {
      const h = harness();
      const out = parse(await h.merge.invoke({ nodeId: 'cmconcat00001' }));
      expect(out.order).toEqual([
        '000002「镜2」',
        '000003「镜3」',
        '000001「镜1」',
      ]);
    });

    it('set_clip_order：只改顺序不拼；不是上游的 id 拒绝且不改动', async () => {
      const h = harness();
      const ok = parse(
        await h.setOrder.invoke({
          nodeId: 'cmconcat00001',
          order: ['0000001'],
        }),
      );
      expect(ok.order).toEqual([
        '000001「镜1」',
        '000002「镜2」',
        '000003「镜3」',
      ]);
      expect(h.createConcat).not.toHaveBeenCalled();

      h.applyOp.mockClear();
      const bad = parse(
        await h.setOrder.invoke({ nodeId: 'cmconcat00001', order: ['ghost'] }),
      );
      expect(String(bad.error)).toContain('不是该拼接节点的上游');
      expect(h.applyOp).not.toHaveBeenCalled();
    });
  });
});
