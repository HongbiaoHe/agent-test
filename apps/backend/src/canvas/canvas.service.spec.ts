/**
 * CanvasService 单元测试（mock Prisma / 队列 / StreamService / media / aborts）。
 *
 * 覆盖冲突模型核心（最易出 bug）：
 * - 运行期 user 结构变更被拒（CANVAS_BUSY）
 * - 空闲期 user 带过期 baseRevision → CANVAS_CONFLICT
 * - agent add_node：建节点 + 追加 op + revision CAS 自增 + 广播 canvas_patch
 * - moveNode：LWW，不占 revision，广播 move_node
 */
import { getQueueToken } from '@nestjs/bullmq';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { AbortRegistry } from '../agent/abort-registry';
import { CHECKPOINTER } from '../agent/checkpointer.provider';
import { CANVAS_ABORTS } from './canvas.abort';
import { CanvasService, reorderBySource } from './canvas.service';
import { clipOrderTag, NODE_LABEL_MAX } from './canvas.types';
import { PrismaService } from '../prisma/prisma.service';
import { StreamService } from '../events/stream.service';
import { MediaService } from '../media/media.service';
import { MediaAnalysisService } from '../media-analysis/media-analysis.service';
import { BusinessException } from '../common/errors/business.exception';
import { MediaUploadService } from '../media/media-upload.service';
import { ErrorCodes } from '../common/errors/error-code';
import type { AddNodeOp, UpdateNodeOp } from './canvas.types';

interface MockTx {
  canvasSession: { findUnique: jest.Mock; updateMany: jest.Mock };
  canvasNode: {
    create: jest.Mock;
    findFirst: jest.Mock;
    findMany: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  canvasEdge: {
    upsert: jest.Mock;
    deleteMany: jest.Mock;
    aggregate: jest.Mock;
    findMany: jest.Mock;
    update: jest.Mock;
  };
  canvasOp: { create: jest.Mock };
}

function makeTx(): MockTx {
  return {
    canvasSession: { findUnique: jest.fn(), updateMany: jest.fn() },
    canvasNode: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    canvasEdge: {
      upsert: jest.fn(),
      deleteMany: jest.fn(),
      // 新边接末尾：取该终点入边的最大序号（缺省没有入边）
      aggregate: jest.fn().mockResolvedValue({ _max: { position: null } }),
      // 成环检查读全部连线（缺省画布上没有连线）
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    canvasOp: { create: jest.fn() },
  };
}

describe('CanvasService', () => {
  let service: CanvasService;
  let tx: MockTx;
  const mockPrisma = {
    $transaction: jest.fn(),
    canvasNode: {
      updateMany: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    canvasSession: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    canvasRun: { aggregate: jest.fn(), deleteMany: jest.fn() },
    canvasTokenUsage: { deleteMany: jest.fn() },
    canvasMessage: {
      deleteMany: jest.fn(),
      count: jest.fn(),
      create: jest.fn(),
    },
    mediaVersion: { findMany: jest.fn() },
  };
  // checkpointer：清空会话时需删掉该 thread 的 agent 上下文（RedisSaver.deleteThread）
  const mockCheckpointer = { deleteThread: jest.fn() };
  const mockStream = { publish: jest.fn() };
  const mockQueue = { add: jest.fn() };
  const mockMedia = {
    cancelByConversation: jest.fn(),
    commitAttachments: jest.fn(),
    pauseVersions: jest.fn(),
    resumeVersions: jest.fn(),
  };
  const mockUploads = { store: jest.fn() };
  const mockAnalysis = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    analyzeAndWait: jest.fn(),
  };

  beforeEach(async () => {
    tx = makeTx();
    // $transaction(cb) → cb(tx)
    mockPrisma.$transaction.mockImplementation((cb: (t: MockTx) => unknown) =>
      cb(tx),
    );
    const module = await Test.createTestingModule({
      providers: [
        CanvasService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: mockStream },
        { provide: getQueueToken('canvas-run'), useValue: mockQueue },
        { provide: MediaService, useValue: mockMedia },
        { provide: MediaUploadService, useValue: mockUploads },
        { provide: MediaAnalysisService, useValue: mockAnalysis },
        { provide: CANVAS_ABORTS, useValue: new AbortRegistry() },
        { provide: CHECKPOINTER, useValue: mockCheckpointer },
      ],
    }).compile();
    service = module.get(CanvasService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('agentCanvasContext 的关注范围裁剪', () => {
    /** buildSnapshot 走 canvasSession.findUnique（include nodes/edges）+ canvasRun.aggregate */
    function seedCanvas(focusNodeIds: unknown) {
      mockPrisma.canvasSession.findUnique.mockResolvedValue({
        id: 's1',
        title: 't',
        status: 'idle',
        model: null,
        thinkingLevel: null,
        revision: 1,
        focusNodeIds,
        nodes: [
          {
            id: 'aaaaaa1',
            type: 'image_upload',
            x: 0,
            y: 0,
            version: 1,
            label: 'A',
            text: null,
            prompt: null,
            assetPath: null,
            mediaGenerationId: null,
          },
          {
            id: 'bbbbbb2',
            type: 'image_gen',
            x: 400,
            y: 0,
            version: 1,
            label: 'B',
            text: null,
            prompt: null,
            assetPath: null,
            mediaGenerationId: null,
          },
          {
            id: 'cccccc3',
            type: 'video_gen',
            x: 800,
            y: 0,
            version: 1,
            label: 'C',
            text: null,
            prompt: null,
            assetPath: null,
            mediaGenerationId: null,
          },
        ],
        edges: [
          { id: 'e1', source: 'aaaaaa1', target: 'bbbbbb2' },
          { id: 'e2', source: 'bbbbbb2', target: 'cccccc3' },
        ],
      });
      mockPrisma.mediaVersion.findMany.mockResolvedValue([]);
      mockPrisma.canvasRun.aggregate.mockResolvedValue({
        _sum: { totalTokens: 0 },
      });
    }

    it('未圈定时列出全部节点与连线', async () => {
      seedCanvas(null);
      const text = await service.agentCanvasContext('s1');
      expect(text).toContain('节点（3）');
      expect(text).toContain('连线（2）');
      expect(text).not.toContain('### 关注范围');
    });

    /**
     * text 节点下线时没做数据迁移，库里仍有 type='text' 的历史行。快照层按
     * isCanvasNodeType 把它们连同相关连线一起滤掉——否则老画布一打开，前端要为一个
     * 已不存在的类型写分支，agent 也会看到一种它没有工具可操作的节点。
     */
    it('库里遗留的已下线类型节点连同相关连线一并滤掉', async () => {
      seedCanvas(null);
      mockPrisma.canvasSession.findUnique.mockResolvedValue({
        id: 's1',
        title: 't',
        status: 'idle',
        model: null,
        thinkingLevel: null,
        revision: 1,
        focusNodeIds: null,
        nodes: [
          {
            id: 'legacy1',
            type: 'text',
            x: 0,
            y: 0,
            version: 1,
            label: '旧提示词',
            prompt: null,
            assetPath: null,
            mediaGenerationId: null,
          },
          {
            id: 'bbbbbb2',
            type: 'image_gen',
            x: 400,
            y: 0,
            version: 1,
            label: 'B',
            prompt: '出图',
            assetPath: null,
            mediaGenerationId: null,
          },
        ],
        edges: [{ id: 'e1', source: 'legacy1', target: 'bbbbbb2' }],
      });

      const text = await service.agentCanvasContext('s1');

      expect(text).toContain('节点（1）');
      expect(text).not.toContain('legacy1');
      expect(text).not.toContain('旧提示词');
      // 那条边的一端已不存在，也不能留
      expect(text).toContain('连线（0）');
    });

    it('圈定后只列圈中的节点，连线取至少一端在圈内的', async () => {
      seedCanvas(['bbbbbb2']);
      const text = await service.agentCanvasContext('s1');
      expect(text).toContain('节点（1）');
      // 只剩 B 自己；两条边都碰到 B，故都保留（模型才知道 B 的上游从哪来）
      expect(text).toContain('连线（2）');
      expect(text).not.toMatch(/- aaaaaa1 \[image_upload\]/);
      expect(text).toContain('用户已圈定 1 个节点加入本次对话');
      expect(text).toContain('画布上另有 2 个节点未圈定');
    });

    it('安全区仍按全部节点计算（否则新节点会压在圈外的节点上）', async () => {
      seedCanvas(['aaaaaa1']);
      const text = await service.agentCanvasContext('s1');
      // 最右的 C 在 x=800，加卡宽 280 与间距 40 → 右侧安全线 1120
      expect(text).toContain('右侧 x ≥ 1120');
    });

    /**
     * 卡面 = 满宽画面，高度随画幅：9:16 的卡实测 457px，按固定 220 估高时下方安全线
     * 落在卡片中段，agent 往下排的节点就叠上去了。
     */
    describe('下方安全线按节点画幅估高', () => {
      function seedOne(
        type: string,
        mediaParams: Record<string, string> | null,
      ) {
        mockPrisma.canvasSession.findUnique.mockResolvedValue({
          id: 's1',
          title: 't',
          status: 'idle',
          model: null,
          thinkingLevel: null,
          revision: 1,
          focusNodeIds: null,
          nodes: [
            {
              id: 'aaaaaa1',
              type,
              x: 0,
              y: 0,
              version: 1,
              label: 'A',
              prompt: null,
              assetPath: null,
              mediaGenerationId: null,
              mediaParams,
            },
          ],
          edges: [],
        });
        mockPrisma.mediaVersion.findMany.mockResolvedValue([]);
      }

      it('9:16：卡高 ≈ 256×16/9 + 边框 = 458，下方安全线 498', async () => {
        seedOne('video_gen', { aspect_ratio: '9:16' });
        const text = await service.agentCanvasContext('s1');
        expect(text).toContain('下方 y ≥ 498');
      });

      it('16:9：卡比旧估高矮，仍按 220 留位，下方安全线 260', async () => {
        seedOne('image_gen', { aspect_ratio: '16:9' });
        const text = await service.agentCanvasContext('s1');
        expect(text).toContain('下方 y ≥ 260');
      });

      it('拿不到画幅（上传 / 拼接 / 未设画幅）按 9:16 保守估', async () => {
        seedOne('video_concat', null);
        const text = await service.agentCanvasContext('s1');
        expect(text).toContain('下方 y ≥ 498');
      });

      it('同批纵向间隔按画幅给出', async () => {
        seedOne('image_gen', { aspect_ratio: '16:9' });
        const text = await service.agentCanvasContext('s1');
        expect(text).toContain('9:16 ≥ 498px');
      });
    });
  });

  it('运行期 user 结构变更被拒（CANVAS_BUSY）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    const op: UpdateNodeOp = { op: 'update_node', nodeId: 'n1', prompt: 'x' };
    await expect(service.applyOp('s1', 'user', op, 3)).rejects.toMatchObject({
      errCode: ErrorCodes.CANVAS_BUSY.code,
    });
    expect(tx.canvasNode.update).not.toHaveBeenCalled();
    expect(mockStream.publish).not.toHaveBeenCalled();
  });

  it('空闲期 user 带过期 baseRevision → CANVAS_CONFLICT', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'idle',
      revision: 5,
    });
    const op: UpdateNodeOp = { op: 'update_node', nodeId: 'n1', prompt: 'x' };
    await expect(service.applyOp('s1', 'user', op, 4)).rejects.toMatchObject({
      errCode: ErrorCodes.CANVAS_CONFLICT.code,
    });
    expect(tx.canvasNode.update).not.toHaveBeenCalled();
  });

  it('agent add_node：建节点 + 追加 op + revision 自增 + 广播 canvas_patch', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 5,
    });
    tx.canvasNode.create.mockResolvedValue({
      id: 'n-new',
      type: 'image_gen',
      x: 10,
      y: 20,
      version: 0,
      label: null,
      prompt: 'hi',
      assetPath: null,
      mediaGenerationId: null,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });

    const op: AddNodeOp = {
      op: 'add_node',
      type: 'image_gen',
      x: 10,
      y: 20,
      prompt: 'hi',
    };
    const r = await service.applyOp('s1', 'agent', op);

    expect(r.revision).toBe(6);
    expect(r.patch).toMatchObject({ op: 'add_node', revision: 6 });
    expect(tx.canvasOp.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ seq: 6, actor: 'agent' }),
      }),
    );
    // revision CAS：where 带旧 revision
    expect(tx.canvasSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 's1', revision: 5 },
        data: { revision: 6 },
      }),
    );
    expect(mockStream.publish).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ type: 'canvas_patch' }),
    );
  });

  it('add_node：音频生成节点出片后的 outputs 是 audio（下游生视频据此当参考音频）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 1,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.create.mockResolvedValue({
      id: 'n-audio',
      type: 'audio_gen',
      x: 0,
      y: 0,
      version: 0,
      label: '旁白',
      prompt: '清晨，城市慢慢醒来。',
      assetPath: null,
      mediaGenerationId: 'g-audio',
    });
    mockPrisma.mediaVersion.findMany.mockResolvedValue([
      { id: 'v-audio', generationId: 'g-audio', status: 'done' },
    ]);
    const r = await service.applyOp('s1', 'agent', {
      op: 'add_node',
      type: 'audio_gen',
      prompt: '清晨，城市慢慢醒来。',
      mediaGenerationId: 'g-audio',
    });
    expect(r.patch).toMatchObject({
      op: 'add_node',
      node: {
        type: 'audio_gen',
        outputs: [{ type: 'audio', content: 'v-audio' }],
      },
    });
  });

  it('add_node：上传节点的 outputs 来自挂上的上传版本；只有遗留 assetPath 的不产出', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 1,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    const base = {
      id: 'n-new',
      type: 'audio_upload',
      x: 0,
      y: 0,
      version: 0,
      label: null,
      prompt: null,
      assetPath: null,
      mediaGenerationId: null,
    };

    // agent 摆附件：建时就挂 generation，patch 里立刻带上 JOIN 出来的输出
    tx.canvasNode.create.mockResolvedValue({
      ...base,
      mediaGenerationId: 'g-up',
    });
    mockPrisma.mediaVersion.findMany.mockResolvedValue([
      { id: 'v-up', generationId: 'g-up', status: 'done' },
    ]);
    const attached = await service.applyOp('s1', 'agent', {
      op: 'add_node',
      type: 'audio_upload',
      mediaGenerationId: 'g-up',
    });
    expect(tx.canvasNode.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ mediaGenerationId: 'g-up' }),
    });
    expect(attached.patch).toMatchObject({
      op: 'add_node',
      node: { outputs: [{ type: 'audio', content: 'v-up' }] },
    });

    // 早年模拟上传的 image_upload 只有 assetPath：拿不出版本 id，当作还没传
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 2,
    });
    tx.canvasNode.create.mockResolvedValue({
      ...base,
      type: 'image_upload',
      assetPath: '/a.png',
    });
    const legacy = await service.applyOp('s1', 'agent', {
      op: 'add_node',
      type: 'image_upload',
      assetPath: '/a.png',
    });
    expect(legacy.patch).toMatchObject({ node: { outputs: [] } });
  });

  describe('inspectMedia（inspect_node_media 的执行端）', () => {
    it('只分析这块画布节点上挂着的版本；别处的版本回 not_found、不投分析', async () => {
      mockPrisma.canvasNode.findMany.mockResolvedValue([
        { mediaGenerationId: 'g-mine' },
      ]);
      mockPrisma.mediaVersion.findMany.mockResolvedValue([
        { id: 'v-mine', generationId: 'g-mine' },
        { id: 'v-other', generationId: 'g-other' },
      ]);
      mockAnalysis.analyzeAndWait.mockResolvedValue([
        {
          versionId: 'v-mine',
          status: 'done',
          summary: '一副耳机',
          detail: { subject: '耳机' },
          error: null,
        },
      ]);

      const ac = new AbortController();
      const r = await service.inspectMedia(
        's1',
        ['v-mine', 'v-other'],
        ac.signal,
      );

      // 只按这几个版本的生成去查本画布节点，不扫整块画布
      expect(mockPrisma.canvasNode.findMany).toHaveBeenCalledWith({
        where: {
          sessionId: 's1',
          mediaGenerationId: { in: ['g-mine', 'g-other'] },
        },
        select: { mediaGenerationId: true },
      });
      // 取消信号一路传到等待
      expect(mockAnalysis.analyzeAndWait).toHaveBeenCalledWith(
        ['v-mine'],
        expect.any(Number),
        ac.signal,
      );
      expect(r).toEqual([
        {
          versionId: 'v-mine',
          status: 'done',
          summary: '一副耳机',
          detail: { subject: '耳机' },
          error: null,
        },
        {
          versionId: 'v-other',
          status: 'not_found',
          summary: null,
          detail: null,
          error: null,
        },
      ]);
    });

    it('等不到分析结果的回 pending；版本都不存在就不查节点', async () => {
      mockPrisma.canvasNode.findMany.mockResolvedValue([
        { mediaGenerationId: 'g-mine' },
      ]);
      mockPrisma.mediaVersion.findMany.mockResolvedValue([
        { id: 'v-mine', generationId: 'g-mine' },
      ]);
      mockAnalysis.analyzeAndWait.mockResolvedValue([
        {
          versionId: 'v-mine',
          status: 'pending',
          summary: null,
          detail: null,
          error: null,
        },
      ]);
      expect((await service.inspectMedia('s1', ['v-mine']))[0].status).toBe(
        'pending',
      );

      mockPrisma.canvasNode.findMany.mockClear();
      mockAnalysis.analyzeAndWait.mockResolvedValue([]);
      mockPrisma.mediaVersion.findMany.mockResolvedValue([]);
      const none = await service.inspectMedia('s1', ['v-nope']);
      expect(none[0].status).toBe('not_found');
      expect(mockPrisma.canvasNode.findMany).not.toHaveBeenCalled();
      expect(mockAnalysis.analyzeAndWait).toHaveBeenLastCalledWith(
        [],
        expect.any(Number),
        undefined,
      );
    });
  });

  describe('uploadNodeFile（给上传节点传文件）', () => {
    const file = {
      contentType: 'video/mp4',
      size: 1024,
      filename: 'clip.mp4',
      body: Readable.from([]),
    };

    beforeEach(() => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'idle',
        revision: 3,
      });
    });

    it('传完落 done 版本并挂到节点上；没起名的节点用文件名当标题', async () => {
      mockPrisma.canvasNode.findFirst.mockResolvedValue({
        type: 'video_upload',
        label: null,
      });
      mockUploads.store.mockResolvedValue({
        generationId: 'g-1',
        versionId: 'v-1',
        filename: 'clip.mp4',
      });
      const applyOp = jest.spyOn(service, 'applyOp').mockResolvedValue({
        revision: 4,
        patch: { op: 'clear', revision: 4 },
      });

      const r = await service.uploadNodeFile('s1', 't1', 'u1', 'n1', file);

      expect(mockUploads.store).toHaveBeenCalledWith({
        ...file,
        conversationId: 's1',
        userId: 'u1',
        status: 'done',
      });
      expect(applyOp).toHaveBeenCalledWith('s1', 'user', {
        op: 'update_node',
        nodeId: 'n1',
        mediaGenerationId: 'g-1',
        label: 'clip.mp4',
      });
      expect(r).toEqual({ generationId: 'g-1', versionId: 'v-1' });
    });

    it('文件名超过标题上限时截断后再当标题（否则传完文件反被标题校验拒掉）', async () => {
      const longName = 'n'.repeat(250) + '.mp4';
      mockPrisma.canvasNode.findFirst.mockResolvedValue({
        type: 'video_upload',
        label: null,
      });
      mockUploads.store.mockResolvedValue({
        generationId: 'g-1',
        versionId: 'v-1',
        filename: longName,
      });
      const applyOp = jest.spyOn(service, 'applyOp').mockResolvedValue({
        revision: 4,
        patch: { op: 'clear', revision: 4 },
      });

      await service.uploadNodeFile('s1', 't1', 'u1', 'n1', {
        ...file,
        filename: longName,
      });

      expect(applyOp).toHaveBeenCalledWith(
        's1',
        'user',
        expect.objectContaining({ label: 'n'.repeat(NODE_LABEL_MAX) }),
      );
    });

    it('文件类型与节点不符 → CANVAS_UPLOAD_TYPE_MISMATCH，不中转', async () => {
      mockPrisma.canvasNode.findFirst.mockResolvedValue({
        type: 'image_upload',
        label: null,
      });
      await expect(
        service.uploadNodeFile('s1', 't1', 'u1', 'n1', file),
      ).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_UPLOAD_TYPE_MISMATCH.code,
      });
      expect(mockUploads.store).not.toHaveBeenCalled();
    });

    it('不是上传节点 → CANVAS_UPLOAD_TYPE_MISMATCH，不中转', async () => {
      mockPrisma.canvasNode.findFirst.mockResolvedValue({
        type: 'video_gen',
        label: null,
      });
      await expect(
        service.uploadNodeFile('s1', 't1', 'u1', 'n1', file),
      ).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_UPLOAD_TYPE_MISMATCH.code,
      });
      expect(mockUploads.store).not.toHaveBeenCalled();
    });

    it('运行期只读 → CANVAS_BUSY，不中转', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'running',
        revision: 3,
      });
      await expect(
        service.uploadNodeFile('s1', 't1', 'u1', 'n1', file),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_BUSY.code });
      expect(mockUploads.store).not.toHaveBeenCalled();
    });
  });

  describe('appendMessage 附件', () => {
    beforeEach(() => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        status: 'idle',
      });
      mockPrisma.canvasMessage.count.mockResolvedValue(2);
    });

    it('附件转正后存进消息 content；只发附件时本轮目标回退成文件名', async () => {
      const attachment = {
        versionId: 'v-a',
        type: 'image',
        url: 'https://cdn/x.png',
        filename: 'x.png',
        contentType: 'image/png',
      };
      mockMedia.commitAttachments.mockResolvedValue([attachment]);

      await service.appendMessage(
        's1',
        '',
        't1',
        'u1',
        undefined,
        undefined,
        undefined,
        ['v-a'],
      );

      expect(mockMedia.commitAttachments).toHaveBeenCalledWith('s1', 'u1', [
        'v-a',
      ]);
      expect(mockPrisma.canvasMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          role: 'user',
          content: { text: '', attachments: [attachment] },
          seq: 2,
        }),
      });
      expect(mockQueue.add).toHaveBeenCalledWith('run', {
        sessionId: 's1',
        goal: 'x.png',
      });
    });

    it('发送即为附件投理解任务；投递失败不拦发送', async () => {
      mockMedia.commitAttachments.mockResolvedValue([
        {
          versionId: 'v-a',
          type: 'image',
          url: 'https://cdn/x.png',
          filename: 'x.png',
          contentType: 'image/png',
        },
      ]);
      mockAnalysis.enqueue.mockRejectedValueOnce(new Error('redis down'));

      await service.appendMessage(
        's1',
        '看看这张图',
        't1',
        'u1',
        undefined,
        undefined,
        undefined,
        ['v-a'],
      );

      expect(mockAnalysis.enqueue).toHaveBeenCalledWith(['v-a']);
      // 消息照常落库、run 照常入队
      expect(mockPrisma.canvasMessage.create).toHaveBeenCalled();
      expect(mockQueue.add).toHaveBeenCalledWith('run', {
        sessionId: 's1',
        goal: '看看这张图',
      });
    });

    it('正文与附件都没有 → CANVAS_GOAL_EMPTY，不写库', async () => {
      await expect(
        service.appendMessage('s1', '  ', 't1', 'u1'),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_GOAL_EMPTY.code });
      expect(mockPrisma.canvasMessage.create).not.toHaveBeenCalled();
    });

    it('附件不合法 → 整条拒绝，会话状态不动', async () => {
      mockMedia.commitAttachments.mockRejectedValue(
        new Error('MEDIA_ATTACHMENT_INVALID'),
      );
      await expect(
        service.appendMessage(
          's1',
          'hi',
          't1',
          'u1',
          undefined,
          undefined,
          undefined,
          ['v-x'],
        ),
      ).rejects.toThrow('MEDIA_ATTACHMENT_INVALID');
      expect(mockPrisma.canvasSession.update).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });

  it('add_edge：image_upload → image_gen 合法（参考图），落库并广播', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'a', type: 'image_upload' },
      { id: 'b', type: 'image_gen' },
    ]);
    tx.canvasEdge.upsert.mockResolvedValue({
      id: 'e1',
      source: 'a',
      target: 'b',
    });

    const r = await service.applyOp('s1', 'agent', {
      op: 'add_edge',
      source: 'a',
      target: 'b',
    });
    expect(r.patch).toMatchObject({ op: 'add_edge', edge: { id: 'e1' } });
    expect(tx.canvasEdge.upsert).toHaveBeenCalled();
  });

  it('add_edge：新边接在该终点入边的末尾（最大序号 + 1）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'v3', type: 'video_gen' },
      { id: 'c', type: 'video_concat' },
    ]);
    tx.canvasEdge.aggregate.mockResolvedValue({ _max: { position: 1 } });
    tx.canvasEdge.upsert.mockResolvedValue({
      id: 'e3',
      source: 'v3',
      target: 'c',
    });

    await service.applyOp('s1', 'agent', {
      op: 'add_edge',
      source: 'v3',
      target: 'c',
    });

    expect(tx.canvasEdge.aggregate).toHaveBeenCalledWith({
      where: { sessionId: 's1', target: 'c' },
      _max: { position: true },
    });
    expect(tx.canvasEdge.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ position: 2 }) as unknown,
        update: {},
      }),
    );
  });

  it('reorder_inputs：按给定顺序改序号，只写变了的，patch 带全部入边的新顺序', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    // 现状：镜2、镜3、镜1（并发连线落乱了）
    tx.canvasEdge.findMany.mockResolvedValue([
      { id: 'e2', source: 'v2', position: 0 },
      { id: 'e3', source: 'v3', position: 1 },
      { id: 'e1', source: 'v1', position: 2 },
    ]);

    const r = await service.applyOp('s1', 'agent', {
      op: 'reorder_inputs',
      nodeId: 'c',
      sourceIds: ['v1', 'v2'],
    });

    // v1、v2 排最前，没列出的 v3 接在后面
    expect(r.patch).toEqual({
      op: 'reorder_inputs',
      nodeId: 'c',
      edgeIds: ['e1', 'e2', 'e3'],
      revision: 4,
    });
    expect(tx.canvasEdge.update.mock.calls).toEqual([
      [{ where: { id: 'e1' }, data: { position: 0 } }],
      [{ where: { id: 'e2' }, data: { position: 1 } }],
      [{ where: { id: 'e3' }, data: { position: 2 } }],
    ]);
  });

  it('add_edge：video_gen → image_gen 非法（image_gen 只收 image）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'a', type: 'video_gen' },
      { id: 'b', type: 'image_gen' },
    ]);

    await expect(
      service.applyOp('s1', 'agent', {
        op: 'add_edge',
        source: 'a',
        target: 'b',
      }),
    ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_EDGE_INVALID.code });
    expect(tx.canvasEdge.upsert).not.toHaveBeenCalled();
  });

  it('add_edge：video_gen → video_gen 合法（video 入边只串联画布，不参与生成）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'a', type: 'video_gen' },
      { id: 'b', type: 'video_gen' },
    ]);
    tx.canvasEdge.upsert.mockResolvedValue({
      id: 'e3',
      source: 'a',
      target: 'b',
    });

    const r = await service.applyOp('s1', 'agent', {
      op: 'add_edge',
      source: 'a',
      target: 'b',
    });
    expect(r.patch).toMatchObject({ op: 'add_edge', edge: { id: 'e3' } });
  });

  it('add_edge：image_gen → video_gen 合法（图作首帧）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'a', type: 'image_gen' },
      { id: 'b', type: 'video_gen' },
    ]);
    tx.canvasEdge.upsert.mockResolvedValue({
      id: 'e2',
      source: 'a',
      target: 'b',
    });

    const r = await service.applyOp('s1', 'agent', {
      op: 'add_edge',
      source: 'a',
      target: 'b',
    });
    expect(r.patch).toMatchObject({ op: 'add_edge', edge: { id: 'e2' } });
  });

  it('add_edge：指向无输入端口的 image_upload 节点 → CANVAS_EDGE_INVALID，不落库', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    // revision CAS 在 op 分派之前跑，故仍要 mock；校验抛错后整个事务回滚
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findMany.mockResolvedValue([
      { id: 'a', type: 'image_gen' },
      { id: 'b', type: 'image_upload' },
    ]);

    await expect(
      service.applyOp('s1', 'agent', {
        op: 'add_edge',
        source: 'a',
        target: 'b',
      }),
    ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_EDGE_INVALID.code });
    expect(tx.canvasEdge.upsert).not.toHaveBeenCalled();
  });

  describe('add_edge 不许成环', () => {
    beforeEach(() => {
      tx.canvasSession.findUnique.mockResolvedValue({
        id: 's1',
        status: 'running',
        revision: 3,
      });
      tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
      tx.canvasNode.findMany.mockResolvedValue([
        { id: 'a', type: 'image_gen' },
        { id: 'b', type: 'image_gen' },
        { id: 'c', type: 'image_gen' },
      ]);
    });

    it('自环 → CANVAS_EDGE_CYCLE，不落库', async () => {
      await expect(
        service.applyOp('s1', 'agent', {
          op: 'add_edge',
          source: 'a',
          target: 'a',
        }),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_EDGE_CYCLE.code });
      expect(tx.canvasEdge.upsert).not.toHaveBeenCalled();
    });

    /** 按 where.source.in 返回出边，模拟逐层查询 */
    const edgesFrom =
      (edges: { source: string; target: string }[]) =>
      ({ where }: { where: { source: { in: string[] } } }) =>
        Promise.resolve(
          edges
            .filter((e) => where.source.in.includes(e.source))
            .map(({ target }) => ({ target })),
        );

    it('经别的节点绕回来（b→c→a 已在，再连 a→b）→ CANVAS_EDGE_CYCLE', async () => {
      tx.canvasEdge.findMany.mockImplementation(
        edgesFrom([
          { source: 'b', target: 'c' },
          { source: 'c', target: 'a' },
        ]),
      );
      await expect(
        service.applyOp('s1', 'agent', {
          op: 'add_edge',
          source: 'a',
          target: 'b',
        }),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_EDGE_CYCLE.code });
      expect(tx.canvasEdge.upsert).not.toHaveBeenCalled();
    });

    it('同向已有路径（a→b→c 再连 a→c）不算环，照常落库；只查 c 下游的出边', async () => {
      tx.canvasEdge.findMany.mockImplementation(
        edgesFrom([
          { source: 'a', target: 'b' },
          { source: 'b', target: 'c' },
        ]),
      );
      tx.canvasEdge.upsert.mockResolvedValue({
        id: 'e9',
        source: 'a',
        target: 'c',
      });
      const r = await service.applyOp('s1', 'agent', {
        op: 'add_edge',
        source: 'a',
        target: 'c',
      });
      expect(r.patch).toMatchObject({ op: 'add_edge', edge: { id: 'e9' } });
      expect(tx.canvasEdge.findMany).toHaveBeenCalledWith({
        where: { sessionId: 's1', source: { in: ['c'] } },
        select: { target: true },
      });
    });
  });

  it.each([
    [
      'label 超过 191 字',
      { op: 'add_node', type: 'image_gen', label: 'L'.repeat(192) },
    ],
    ['x = 1e308', { op: 'add_node', type: 'image_gen', x: 1e308 }],
    ['y = NaN', { op: 'update_node', nodeId: 'n1', y: Number.NaN }],
    ['x = -Infinity', { op: 'update_node', nodeId: 'n1', x: -Infinity }],
  ] as const)(
    '节点字段越界（%s）→ CANVAS_NODE_FIELD_INVALID，事务都不开',
    async (_name, op) => {
      await expect(service.applyOp('s1', 'agent', op)).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_NODE_FIELD_INVALID.code,
      });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('label 按字符计：191 个 emoji（UTF-16 长度 382）不算超长', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 3,
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    tx.canvasNode.findFirst.mockResolvedValue({ id: 'n1' });
    tx.canvasNode.update.mockResolvedValue({ id: 'n1', type: 'image_gen' });
    await service
      .applyOp('s1', 'agent', {
        op: 'update_node',
        nodeId: 'n1',
        label: '😀'.repeat(NODE_LABEL_MAX),
      })
      .catch(() => undefined); // 只关心字段校验有没有拦：拦了就不会开事务
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });

  it('update_node 回填 mediaGenerationId：patch 带上生成状态（排队中也看得见）', async () => {
    tx.canvasSession.findUnique.mockResolvedValue({
      id: 's1',
      status: 'running',
      revision: 5,
    });
    tx.canvasNode.findFirst.mockResolvedValue({ id: 'n1' });
    tx.canvasNode.update.mockResolvedValue({
      id: 'n1',
      type: 'video_gen',
      x: 0,
      y: 0,
      version: 1,
      label: null,
      text: null,
      prompt: null,
      assetPath: null,
      mediaGenerationId: 'g1',
    });
    tx.canvasSession.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.mediaVersion.findMany.mockResolvedValue([
      { id: 'v1', generationId: 'g1', status: 'queued' },
    ]);

    const op: UpdateNodeOp = {
      op: 'update_node',
      nodeId: 'n1',
      mediaGenerationId: 'g1',
    };
    const r = await service.applyOp('s1', 'agent', op);

    // 不带状态的话前端只能等 worker 真正开跑才知道这个节点在生成队列里
    expect(r.patch).toMatchObject({
      op: 'update_node',
      node: { id: 'n1', mediaVersionId: 'v1', mediaStatus: 'queued' },
    });
  });

  it('moveNode：LWW updateMany + 广播 move_node（不占 revision）', async () => {
    mockPrisma.canvasSession.findFirst.mockResolvedValue({
      id: 's1',
      userId: 'u1',
      status: 'idle',
      revision: 5,
    });
    mockPrisma.canvasNode.updateMany.mockResolvedValue({ count: 1 });

    await service.moveNode('s1', 'n1', 100, 200, 't1');

    expect(mockPrisma.canvasNode.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'n1', sessionId: 's1' },
        data: { x: 100, y: 200 },
      }),
    );
    expect(mockStream.publish).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        type: 'canvas_patch',
        payload: expect.objectContaining({ op: 'move_node', x: 100, y: 200 }),
      }),
    );
  });

  describe('list 分页', () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `c${i}`,
        title: `画布${i}`,
        status: 'idle',
        updatedAt: new Date(),
      }));

    it('满页 → 裁剪到 limit 并给 nextCursor=末项 id（多取一探测）', async () => {
      mockPrisma.canvasSession.findMany.mockResolvedValue(rows(3));
      const r = await service.list('t1', { limit: 2 });
      expect(r.items).toHaveLength(2);
      expect(r.nextCursor).toBe('c1');
      expect(mockPrisma.canvasSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 3,
          orderBy: [
            { pinnedAt: 'desc' },
            { updatedAt: 'desc' },
            { id: 'desc' },
          ],
          select: expect.objectContaining({ pinnedAt: true }),
        }),
      );
    });

    it('不足一页 → nextCursor=null', async () => {
      mockPrisma.canvasSession.findMany.mockResolvedValue(rows(1));
      const r = await service.list('t1', { limit: 2 });
      expect(r.items).toHaveLength(1);
      expect(r.nextCursor).toBeNull();
    });

    it('带 cursor → prisma 调用含 cursor + skip 1', async () => {
      mockPrisma.canvasSession.findMany.mockResolvedValue(rows(1));
      await service.list('t1', { cursor: 'c9', limit: 2 });
      expect(mockPrisma.canvasSession.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ cursor: { id: 'c9' }, skip: 1 }),
      );
    });
  });

  describe('update（重命名 / 置顶）', () => {
    const updated = new Date('2026-10-01T00:00:00Z');
    beforeEach(() => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'idle',
        revision: 0,
      });
      mockPrisma.canvasSession.findUnique.mockResolvedValue({
        updatedAt: updated,
      });
    });
    const dataOf = (n: number) =>
      (
        mockPrisma.canvasSession.update.mock.calls[n][0] as {
          data: Record<string, unknown>;
        }
      ).data;

    it('置顶写入当前时刻、取消置顶清空，且都保留原 updatedAt、不碰标题', async () => {
      await service.update('s1', 't1', { pinned: true });
      await service.update('s1', 't1', { pinned: false });
      expect(dataOf(0).pinnedAt).toBeInstanceOf(Date);
      expect(dataOf(0).updatedAt).toBe(updated);
      expect(dataOf(0)).not.toHaveProperty('title');
      expect(dataOf(1)).toEqual({ pinnedAt: null, updatedAt: updated });
    });

    it('测试模式开关：开 / 关都落库且保留原 updatedAt；环境禁用时拒绝开启、但始终允许关闭', async () => {
      const saved = process.env.CANVAS_MOCK_MEDIA_ENABLED;
      try {
        process.env.CANVAS_MOCK_MEDIA_ENABLED = 'true';
        await service.update('s1', 't1', { mockMedia: true });
        expect(dataOf(0)).toEqual({ mockMedia: true, updatedAt: updated });

        process.env.CANVAS_MOCK_MEDIA_ENABLED = 'false';
        await expect(
          service.update('s1', 't1', { mockMedia: true }),
        ).rejects.toMatchObject({
          errCode: ErrorCodes.CANVAS_MOCK_DISABLED.code,
        });
        expect(mockPrisma.canvasSession.update).toHaveBeenCalledTimes(1);

        await service.update('s1', 't1', { mockMedia: false });
        expect(dataOf(1)).toEqual({ mockMedia: false, updatedAt: updated });
      } finally {
        process.env.CANVAS_MOCK_MEDIA_ENABLED = saved;
      }
    });

    it('重命名去掉首尾空白；不碰置顶，也不保留 updatedAt（改名算一次更新）', async () => {
      await service.update('s1', 't1', { title: '  海报工作流  ' });
      expect(dataOf(0)).toEqual({ title: '海报工作流' });
      expect(mockPrisma.canvasSession.findUnique).not.toHaveBeenCalled();
    });

    it('空白标题拒绝，不写库', async () => {
      await expect(
        service.update('s1', 't1', { title: '   ' }),
      ).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_TITLE_EMPTY.code,
      });
      expect(mockPrisma.canvasSession.update).not.toHaveBeenCalled();
    });

    it('别人的画布：404，不写库', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue(null);
      await expect(
        service.update('x', 't1', { pinned: true }),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_NOT_FOUND.code });
      expect(mockPrisma.canvasSession.update).not.toHaveBeenCalled();
    });
  });

  describe('clearMessages（清空会话记录 + agent 上下文）', () => {
    beforeEach(() => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'idle',
        revision: 3,
      });
    });

    it('空闲期：删消息 + 删 checkpointer thread + status 归 idle + 广播', async () => {
      const r = await service.clearMessages('s1', 't1');

      expect(mockPrisma.canvasMessage.deleteMany).toHaveBeenCalledWith({
        where: { sessionId: 's1' },
      });
      expect(mockCheckpointer.deleteThread).toHaveBeenCalledWith('s1');
      expect(mockPrisma.canvasSession.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 's1' },
          data: { status: 'idle' },
        }),
      );
      expect(mockStream.publish).toHaveBeenCalledWith('s1', {
        type: 'messages_cleared',
        payload: {},
      });
      expect(r).toEqual({ cleared: true });
    });

    it('token 审计（CanvasRun / CanvasTokenUsage）保留不删', async () => {
      await service.clearMessages('s1', 't1');
      expect(mockPrisma.canvasRun.deleteMany).not.toHaveBeenCalled();
      expect(mockPrisma.canvasTokenUsage.deleteMany).not.toHaveBeenCalled();
    });

    it('运行期拒绝（CANVAS_BUSY），不删任何数据', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'running',
        revision: 3,
      });
      await expect(service.clearMessages('s1', 't1')).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_BUSY.code,
      });
      expect(mockPrisma.canvasMessage.deleteMany).not.toHaveBeenCalled();
      expect(mockCheckpointer.deleteThread).not.toHaveBeenCalled();
    });

    it('checkpointer 删除失败不影响清空（DB 已清即成功）', async () => {
      mockCheckpointer.deleteThread.mockRejectedValueOnce(
        new Error('redis down'),
      );
      await expect(service.clearMessages('s1', 't1')).resolves.toEqual({
        cleared: true,
      });
      expect(mockPrisma.canvasMessage.deleteMany).toHaveBeenCalled();
    });
  });

  describe('clearPlan（手动作废任务计划）', () => {
    beforeEach(() => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'idle',
        revision: 3,
      });
      mockPrisma.canvasMessage.count.mockResolvedValue(7);
    });

    it('追加一条空 plan_update 作废标记（不删历史）+ 广播', async () => {
      const r = await service.clearPlan('s1', 't1');

      expect(mockPrisma.canvasMessage.create).toHaveBeenCalledWith({
        data: {
          sessionId: 's1',
          role: 'assistant',
          type: 'plan_update',
          content: { todos: [] },
          seq: 7,
        },
      });
      expect(mockPrisma.canvasMessage.deleteMany).not.toHaveBeenCalled();
      expect(mockStream.publish).toHaveBeenCalledWith('s1', {
        type: 'plan_update',
        payload: { todos: [] },
      });
      expect(r).toEqual({ cleared: true });
    });

    it('运行期也允许作废（计划归用户掌控，不看 status）', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'running',
        revision: 3,
      });
      await expect(service.clearPlan('s1', 't1')).resolves.toEqual({
        cleared: true,
      });
    });

    it('非本租户 → CANVAS_NOT_FOUND，不写任何标记', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue(null);
      await expect(service.clearPlan('s1', 't-other')).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_NOT_FOUND.code,
      });
      expect(mockPrisma.canvasMessage.create).not.toHaveBeenCalled();
    });
  });

  describe('snapshot totalTokens', () => {
    it('聚合该会话全部 run 的 totalTokens 回传（无 run 时为 0）', async () => {
      // assertOwner 归属校验
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        id: 's1',
        userId: 'u1',
        status: 'idle',
        revision: 0,
      });
      mockPrisma.canvasSession.findUnique.mockResolvedValue({
        id: 's1',
        title: 't',
        status: 'idle',
        model: null,
        revision: 0,
        nodes: [],
        edges: [],
      });
      mockPrisma.canvasRun.aggregate.mockResolvedValue({
        _sum: { totalTokens: 1234 },
      });

      const snap = await service.snapshot('s1', 't1');

      expect(snap.totalTokens).toBe(1234);
      expect(mockPrisma.canvasRun.aggregate).toHaveBeenCalledWith({
        where: { sessionId: 's1' },
        _sum: { totalTokens: true },
      });
    });
  });

  /**
   * 短 id：注入给模型的画布状态用完整 cuid 的后 6 位（完整 id 会让这段膨胀近 3 倍，而它每次
   * 画布变化都要追加进上下文）。工具侧靠 resolveNodeId 反解，短 id / 完整 id 都要吃。
   */
  describe('暂停 / 继续的作用范围', () => {
    // a → b → d，a → c；e 不相连。按节点暂停 = 该节点 + 全部下游各自的当前版本
    const node = (id: string, mediaVersionId: string | null) => ({
      id,
      mediaVersionId,
    });
    beforeEach(() => {
      jest.spyOn(service, 'snapshot').mockResolvedValue({
        nodes: [
          node('a', 'va'),
          node('b', 'vb'),
          node('c', null), // 没触发过：没有版本，跳过
          node('d', 'vd'),
          node('e', 've'),
        ],
        edges: [
          { source: 'a', target: 'b' },
          { source: 'a', target: 'c' },
          { source: 'b', target: 'd' },
        ],
      } as unknown as Awaited<ReturnType<CanvasService['snapshot']>>);
      mockMedia.pauseVersions.mockResolvedValue({ paused: 0, skipped: 0 });
      mockMedia.resumeVersions.mockResolvedValue({ resumed: 0 });
    });

    it('按节点暂停：连同所有下游，不碰无关节点', async () => {
      await service.pauseMedia('s1', 't1', 'a');
      expect(mockMedia.pauseVersions).toHaveBeenCalledWith('s1', [
        'va',
        'vb',
        'vd',
      ]);
    });

    it('按节点继续：同样连同下游', async () => {
      await service.resumeMedia('s1', 't1', 'b');
      expect(mockMedia.resumeVersions).toHaveBeenCalledWith('s1', ['vb', 'vd']);
    });

    it('不传节点 = 整张画布', async () => {
      await service.pauseMedia('s1', 't1');
      expect(mockMedia.pauseVersions).toHaveBeenCalledWith('s1', undefined);
    });

    it('节点不存在 → 拒绝', async () => {
      await expect(service.pauseMedia('s1', 't1', 'ghost')).rejects.toThrow(
        BusinessException,
      );
    });
  });

  describe('desktop 本机 agent 的运行锁', () => {
    const later = () => new Date(Date.now() + 30_000);
    const owner = { id: 's1', userId: 'u1', status: 'idle', revision: 3 };

    it('申请：条件 UPDATE 命中即持锁（到期时刻顺延一个 TTL）并推 canvas_lock；服务端 agent 在跑 / 别人持锁 → CANVAS_BUSY', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue(owner);
      mockPrisma.canvasSession.updateMany.mockResolvedValueOnce({ count: 1 });
      const lock = await service.acquireRunLock(
        's1',
        't1',
        'holder-0001',
        '桌面对话',
      );
      expect(lock).toMatchObject({
        holderId: 'holder-0001',
        label: '桌面对话',
      });
      expect(Date.parse(lock.expiresAt) - Date.now()).toBeGreaterThan(50_000);
      const where: unknown =
        mockPrisma.canvasSession.updateMany.mock.calls[0][0];
      expect(where).toMatchObject({
        where: {
          id: 's1',
          tenantId: 't1',
          status: { notIn: ['queued', 'running', 'waiting_approval'] },
        },
      });
      expect(mockStream.publish).toHaveBeenCalledWith('s1', {
        type: 'canvas_lock',
        payload: { runLock: lock },
      });

      mockPrisma.canvasSession.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.acquireRunLock('s1', 't1', 'holder-0002', null),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_BUSY.code });
    });

    it('申请时可指定有效期（画布 MCP 用更短的 20 秒）：到期时刻按传入的 ttl 顺延', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue(owner);
      mockPrisma.canvasSession.updateMany.mockResolvedValueOnce({ count: 1 });
      const before = Date.now();
      const lock = await service.acquireRunLock(
        's1',
        't1',
        'mcp:g1',
        'Claude Code',
        20_000,
      );
      const ttl = Date.parse(lock.expiresAt) - before;
      expect(ttl).toBeGreaterThanOrEqual(20_000);
      expect(ttl).toBeLessThan(21_000);
      const data: unknown =
        mockPrisma.canvasSession.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        data: { runLockExpiresAt: new Date(lock.expiresAt) },
      });
    });

    it('持锁期间：用户结构编辑与上传被拒、服务端 agent 不能开跑；锁过期后恢复', async () => {
      const locked = {
        runLockHolder: 'holder-0001',
        runLockLabel: null,
        runLockExpiresAt: later(),
      };
      tx.canvasSession.findUnique.mockResolvedValue({ ...owner, ...locked });
      const op: UpdateNodeOp = { op: 'update_node', nodeId: 'n1', prompt: 'x' };
      await expect(service.applyOp('s1', 'user', op, 3)).rejects.toMatchObject({
        errCode: ErrorCodes.CANVAS_BUSY.code,
      });
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        ...owner,
        ...locked,
      });
      await expect(
        service.appendMessage('s1', '继续', 't1', 'u1'),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_BUSY.code });
      expect(mockQueue.add).not.toHaveBeenCalled();

      // 过期的锁不算数（desktop 崩溃、心跳停了）
      await expect(
        service.assertRunLockHolder('s1', 't1', 'holder-0001'),
      ).resolves.toBeUndefined();
      mockPrisma.canvasSession.findFirst.mockResolvedValue({
        ...owner,
        ...locked,
        runLockExpiresAt: new Date(Date.now() - 1000),
      });
      await expect(
        service.assertRunLockHolder('s1', 't1', 'holder-0001'),
      ).rejects.toMatchObject({ errCode: ErrorCodes.CANVAS_BUSY.code });
    });

    it('释放：只放自己持有的；放掉了才推 canvas_lock', async () => {
      mockPrisma.canvasSession.findFirst.mockResolvedValue(owner);
      mockPrisma.canvasSession.updateMany.mockResolvedValueOnce({ count: 1 });
      await expect(
        service.releaseRunLock('s1', 't1', 'holder-0001'),
      ).resolves.toEqual({ released: true });
      expect(mockPrisma.canvasSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 's1', tenantId: 't1', runLockHolder: 'holder-0001' },
        }),
      );
      expect(mockStream.publish).toHaveBeenCalledWith('s1', {
        type: 'canvas_lock',
        payload: { runLock: null },
      });
      mockStream.publish.mockClear();
      mockPrisma.canvasSession.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(
        service.releaseRunLock('s1', 't1', 'someone-else'),
      ).resolves.toEqual({ released: false });
      expect(mockStream.publish).not.toHaveBeenCalled();
    });
  });

  describe('短 id 与反解', () => {
    // 同一秒创建的 cuid，前 8 位相同、后 6 位不同 —— 正是不能用前缀、只能用后缀的原因
    const idA = 'cms7n6wca00jjsp0somugi7qu';
    const idB = 'cms7n6wco00jrsp0s6esi073c';

    it('注入文本里的节点与连线 id 都是后 6 位短 id', async () => {
      mockPrisma.canvasSession.findUnique.mockResolvedValue({
        id: 's1',
        title: 't',
        status: 'idle',
        model: null,
        revision: 0,
        nodes: [
          {
            id: idA,
            type: 'image_upload',
            x: 40,
            y: 40,
            label: '创意',
            text: null,
            prompt: null,
            assetPath: null,
            mediaGenerationId: null,
          },
          {
            id: idB,
            type: 'image_gen',
            x: 360,
            y: 40,
            label: null,
            text: null,
            prompt: '出图',
            assetPath: null,
            mediaGenerationId: null,
          },
        ],
        edges: [{ id: 'e1', source: idA, target: idB }],
      });
      mockPrisma.canvasRun.aggregate.mockResolvedValue({
        _sum: { totalTokens: 0 },
      });

      const text = await service.agentCanvasContext('s1');

      expect(text).toContain('- ugi7qu [image_upload] "创意" @(40,40)');
      expect(text).toContain('- si073c [image_gen] "出图" @(360,40)');
      expect(text).toContain('- ugi7qu → si073c'); // 连线两端也用短 id
      expect(text).not.toContain(idA);
      expect(text).not.toContain(idB);
    });

    it('反解：短 id 按后缀匹配，完整 id 精确匹配', async () => {
      mockPrisma.canvasNode.findMany.mockResolvedValue([
        { id: idA },
        { id: idB },
      ]);
      await expect(service.resolveNodeId('s1', 'ugi7qu')).resolves.toBe(idA);
      await expect(service.resolveNodeId('s1', idB)).resolves.toBe(idB);
    });

    it('反解不到 / 后缀有歧义 → null（由工具回明确错误给模型）', async () => {
      mockPrisma.canvasNode.findMany.mockResolvedValue([
        { id: 'aaaaaa' },
        { id: 'bbaaaa' },
      ]);
      await expect(service.resolveNodeId('s1', 'zzzzzz')).resolves.toBeNull();
      // 'aaaa' 同时是两个 id 的后缀 → 歧义，不能猜
      await expect(service.resolveNodeId('s1', 'aaaa')).resolves.toBeNull();
    });
  });
});

describe('reorderBySource / clipOrderTag', () => {
  const edges = [
    { id: 'e2', source: 'v2', target: 'c' },
    { id: 'e3', source: 'v3', target: 'c' },
    { id: 'e1', source: 'v1', target: 'c' },
  ];

  it('列出的按给定顺序排最前，没列出的保持原相对顺序，不存在的 id 忽略、重复的只算一次', () => {
    expect(
      reorderBySource(edges, ['v1', 'ghost', 'v1', 'v3']).map((e) => e.id),
    ).toEqual(['e1', 'e3', 'e2']);
  });

  it('拼接顺序标注：按入边顺序写「短 id「标题」」，没有入边为空', () => {
    const nodes = [
      { id: 'cmnodeaaaaaav1', label: '镜1', type: 'video_gen' },
      { id: 'cmnodeaaaaaav2', label: null, type: 'video_gen' },
    ];
    expect(
      clipOrderTag(
        nodes,
        [
          { source: 'cmnodeaaaaaav2', target: 'c' },
          { source: 'cmnodeaaaaaav1', target: 'c' },
        ],
        'c',
      ),
    ).toBe(' <拼接顺序: aaaav2「video_gen」 → aaaav1「镜1」>');
    expect(clipOrderTag(nodes, [], 'c')).toBe('');
  });
});
