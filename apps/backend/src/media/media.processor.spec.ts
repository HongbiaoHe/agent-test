/**
 * media.processor 单元测试：waitForRef 等待逻辑（参考图就绪性轮询）、参考图地址、拼接取源。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { Job } from 'bullmq';
import {
  AbortRegistry,
  MEDIA_ABORTS,
  MEDIA_PAUSES,
} from '../agent/abort-registry';
import { MediaProcessor } from './media.processor';
import { MediaService } from './media.service';
import { PrismaService } from '../prisma/prisma.service';
import { StreamService } from '../events/stream.service';
import { AigcService } from '../aigc/aigc.service';
import { concatVideos } from './video-concat';
import {
  renderMockAudio,
  renderMockImage,
  renderMockVideo,
} from './mock-media';

// 拼接测试不真跑 ffmpeg：只验证喂给它的源文件路径与内容
jest.mock('./video-concat', () => ({ concatVideos: jest.fn() }));
// 模拟生成不真渲染、不真等：只验证喂给渲染的内容与收尾
jest.mock('./mock-media', (): typeof import('./mock-media') => ({
  ...jest.requireActual<typeof import('./mock-media')>('./mock-media'),
  renderMockAudio: jest.fn(),
  renderMockImage: jest.fn(),
  renderMockVideo: jest.fn(),
  abortableSleep: jest.fn().mockResolvedValue(undefined),
}));

describe('MediaProcessor.waitForRef', () => {
  const mockPrisma = { mediaVersion: { findUnique: jest.fn() } };
  const mockStream = { publish: jest.fn() };
  const mockAigc = {};
  const mockMedia = {};
  let processor: MediaProcessor;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: mockStream },
        { provide: AigcService, useValue: mockAigc },
        { provide: MediaService, useValue: mockMedia },
        { provide: MEDIA_ABORTS, useValue: new AbortRegistry() },
        { provide: MEDIA_PAUSES, useValue: new AbortRegistry() },
      ],
    }).compile();
    processor = module.get(MediaProcessor);
  });

  afterEach(() => jest.clearAllMocks());

  it('ref 已 done → 立即返回版本', async () => {
    mockPrisma.mediaVersion.findUnique.mockResolvedValue({
      id: 'ref-1',
      status: 'done',
      filePath: 'ref-1.png',
    });

    const v = await processor.waitForRef('ref-1', 10, 1_000);
    expect(v.id).toBe('ref-1');
    expect(mockPrisma.mediaVersion.findUnique).toHaveBeenCalledTimes(1);
  });

  it('ref done 且只有 CDN 地址（aigc 产物）→ 视为就绪', async () => {
    mockPrisma.mediaVersion.findUnique.mockResolvedValue({
      id: 'ref-1',
      status: 'done',
      url: 'https://cdn/ref-1.jpg',
      filePath: null,
    });

    const v = await processor.waitForRef('ref-1', 10, 1_000);
    expect(v.url).toBe('https://cdn/ref-1.jpg');
  });

  it('ref done 但既无 url 也无 filePath → 抛错', async () => {
    mockPrisma.mediaVersion.findUnique.mockResolvedValue({
      id: 'ref-1',
      status: 'done',
      url: null,
      filePath: null,
    });

    await expect(processor.waitForRef('ref-1', 10, 1_000)).rejects.toThrow(
      /资产缺失/,
    );
  });

  it('ref generating→done 后继续执行', async () => {
    mockPrisma.mediaVersion.findUnique
      .mockResolvedValueOnce({
        id: 'ref-1',
        status: 'generating',
        filePath: null,
      })
      .mockResolvedValueOnce({
        id: 'ref-1',
        status: 'done',
        filePath: 'ref-1.png',
      });

    const v = await processor.waitForRef('ref-1', 10, 5_000);
    expect(v.id).toBe('ref-1');
    expect(mockPrisma.mediaVersion.findUnique).toHaveBeenCalledTimes(2);
  });

  it('ref queued→done 后继续执行', async () => {
    mockPrisma.mediaVersion.findUnique
      .mockResolvedValueOnce({ id: 'ref-1', status: 'queued', filePath: null })
      .mockResolvedValueOnce({ id: 'ref-1', status: 'queued', filePath: null })
      .mockResolvedValueOnce({
        id: 'ref-1',
        status: 'done',
        filePath: 'ref-1.png',
      });

    const v = await processor.waitForRef('ref-1', 10, 5_000);
    expect(v.id).toBe('ref-1');
    expect(mockPrisma.mediaVersion.findUnique).toHaveBeenCalledTimes(3);
  });

  it('ref 变 failed → 抛错且错误信息含 refId', async () => {
    mockPrisma.mediaVersion.findUnique.mockResolvedValue({
      id: 'ref-1',
      status: 'failed',
      filePath: null,
    });

    await expect(processor.waitForRef('ref-1', 10, 1_000)).rejects.toThrow(
      /ref-1/,
    );
  });

  it('超时 → 抛错且错误信息含 refId', async () => {
    // 始终返回 generating，直到超时
    mockPrisma.mediaVersion.findUnique.mockResolvedValue({
      id: 'ref-1',
      status: 'generating',
      filePath: null,
    });

    await expect(processor.waitForRef('ref-1', 10, 50)).rejects.toThrow(
      /ref-1/,
    );
  });

  it('上游暂停期间不计超时：暂停总时长超过超时也照样等到 done', async () => {
    const paused = { id: 'ref-1', status: 'paused', filePath: null };
    mockPrisma.mediaVersion.findUnique
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce({
        id: 'ref-1',
        status: 'done',
        filePath: 'ref-1.png',
      });

    // 每轮 20ms × 4 次暂停 = 80ms，超过 50ms 的超时
    const v = await processor.waitForRef('ref-1', 20, 50);
    expect(v.id).toBe('ref-1');
  });

  it('ref 不存在 → 抛错', async () => {
    mockPrisma.mediaVersion.findUnique.mockResolvedValue(null);

    await expect(processor.waitForRef('ref-ghost', 10, 1_000)).rejects.toThrow(
      /ref-ghost/,
    );
  });
});

describe('MediaProcessor.process（generate）', () => {
  const version = {
    id: 'v1',
    prompt: 'p',
    model: 'nano-banana-pro',
    channel: 'google',
    params: { aspect_ratio: '16:9' },
    referenceVersionIds: null,
    generation: { id: 'g1', conversationId: 'c1', type: 'image' },
  };
  const mockPrisma = {
    mediaVersion: {
      findUnique: jest.fn().mockResolvedValue(version),
      update: jest.fn(),
    },
  };
  const mockStream = { publish: jest.fn() };
  const mockMedia = {
    callbackUrl: jest.fn().mockResolvedValue(undefined),
    markSubmitted: jest.fn(),
    scheduleReconcile: jest.fn(),
    settleFailed: jest.fn(),
    settlePaused: jest.fn(),
  };
  let aborts: AbortRegistry;
  let pauses: AbortRegistry;
  let processor: MediaProcessor;
  const submit = jest.fn();

  beforeEach(async () => {
    aborts = new AbortRegistry();
    pauses = new AbortRegistry();
    const module = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: mockStream },
        { provide: AigcService, useValue: { submit } },
        { provide: MediaService, useValue: mockMedia },
        { provide: MEDIA_ABORTS, useValue: aborts },
        { provide: MEDIA_PAUSES, useValue: pauses },
      ],
    }).compile();
    processor = module.get(MediaProcessor);
  });

  afterEach(() => jest.clearAllMocks());

  const job = { name: 'generate', data: { versionId: 'v1' } } as Job<{
    versionId: string;
  }>;

  it('正常提交 → 记 task_id 并排对账', async () => {
    submit.mockResolvedValue({
      taskId: 't1',
      config: { channel: 'google', model: 'nano-banana-pro', params: {} },
    });
    await processor.process(job);
    expect(mockMedia.markSubmitted).toHaveBeenCalledWith(
      'v1',
      't1',
      expect.anything(),
    );
    expect(mockMedia.scheduleReconcile).toHaveBeenCalledWith('v1', 1);
    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
  });

  it('提交期间被停止 → 判 cancelled，不排对账', async () => {
    submit.mockImplementation(() => {
      aborts.abort('v1'); // stop 端点恰在提交的 HTTP 调用期间到达
      return Promise.resolve({
        taskId: 't1',
        config: { channel: 'google', model: 'nano-banana-pro', params: {} },
      });
    });
    await processor.process(job);
    expect(mockMedia.markSubmitted).toHaveBeenCalled();
    expect(mockMedia.scheduleReconcile).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).toHaveBeenCalledWith(
      'v1',
      'g1',
      'c1',
      'image',
      '用户已停止',
      'cancelled',
    );
  });

  it('提交前被暂停 → 落 paused，不发单、不判失败', async () => {
    // 拾取后、等参考的这段里暂停接口到达（findUnique 发生在登记暂停窗口之后）
    mockPrisma.mediaVersion.findUnique.mockImplementationOnce(() => {
      expect(pauses.abort('v1')).toBe(true);
      return Promise.resolve(version);
    });
    await processor.process(job);
    expect(mockMedia.settlePaused).toHaveBeenCalledWith('v1');
    expect(submit).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
  });

  it('已经在提交（窗口已关）→ 暂停不生效，照常提交', async () => {
    submit.mockImplementation(() => {
      expect(pauses.abort('v1')).toBe(false); // 云端停不下来，暂停接口据此计入 skipped
      return Promise.resolve({
        taskId: 't1',
        config: { channel: 'google', model: 'nano-banana-pro', params: {} },
      });
    });
    await processor.process(job);
    expect(mockMedia.markSubmitted).toHaveBeenCalled();
    expect(mockMedia.settlePaused).not.toHaveBeenCalled();
  });
});

describe('MediaProcessor 参考图地址', () => {
  const target = {
    id: 'v2',
    prompt: 'p',
    model: 'nano-banana-pro',
    channel: 'google',
    params: {},
    referenceVersionIds: ['ref-1'],
    generation: { id: 'g2', conversationId: 'c1', type: 'image' },
  };
  const ref: {
    id: string;
    status: string;
    url: string | null;
    filePath: string | null;
    providerTaskId: string | null;
  } = {
    id: 'ref-1',
    status: 'done',
    url: null,
    filePath: 'ref-1.jpg',
    providerTaskId: 'task-ref',
  };
  /** 各引用所属 generation 的类型（loadRefUrls 先按它分拣）；没列的默认 image */
  let refTypes: Record<string, string> = {};
  const mockPrisma = {
    mediaVersion: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'v2' ? target : ref),
      ),
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in.map((id) => ({
            id,
            generation: { type: refTypes[id] ?? 'image' },
          })),
        ),
      ),
      update: jest.fn(),
    },
  };
  const mockMedia = {
    callbackUrl: jest.fn().mockResolvedValue(undefined),
    publicAssetUrl: jest.fn(),
    markSubmitted: jest.fn(),
    scheduleReconcile: jest.fn(),
    settleFailed: jest.fn(),
  };
  const mockAigc = {
    submit: jest.fn().mockResolvedValue({
      taskId: 't2',
      config: { channel: 'google', model: 'nano-banana-pro', params: {} },
    }),
    getTask: jest.fn().mockResolvedValue({
      task_id: 'task-ref',
      status: 'completed',
      output_data: { image_url: 'https://assets.example/ref-1.jpg' },
    }),
  };
  let processor: MediaProcessor;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: { publish: jest.fn() } },
        { provide: AigcService, useValue: mockAigc },
        { provide: MediaService, useValue: mockMedia },
        { provide: MEDIA_ABORTS, useValue: new AbortRegistry() },
        { provide: MEDIA_PAUSES, useValue: new AbortRegistry() },
      ],
    }).compile();
    processor = module.get(MediaProcessor);
  });

  afterEach(() => {
    jest.clearAllMocks();
    refTypes = {};
  });

  const job = { name: 'generate', data: { versionId: 'v2' } } as Job<{
    versionId: string;
  }>;
  const submittedRefs = () =>
    (mockAigc.submit.mock.calls[0][0] as { references: unknown[] }).references;

  it('参考图已存 CDN 地址：直接用它，不签名也不查 aigc', async () => {
    mockPrisma.mediaVersion.findUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'v2'
            ? target
            : { ...ref, url: 'https://cdn/ref-1.jpg', filePath: null },
        ),
    );
    await processor.process(job);
    expect(mockMedia.publicAssetUrl).not.toHaveBeenCalled();
    expect(mockAigc.getTask).not.toHaveBeenCalled();
    expect(submittedRefs()).toEqual([
      { type: 'image', role: 'reference', url: 'https://cdn/ref-1.jpg' },
    ]);
  });

  it('有公网基址：用我方签名地址，不查 aigc', async () => {
    mockPrisma.mediaVersion.findUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'v2' ? target : ref),
    );
    mockMedia.publicAssetUrl.mockResolvedValue('https://tunnel/ref-1.jpg?t=x');
    await processor.process(job);
    expect(mockAigc.getTask).not.toHaveBeenCalled();
    expect(submittedRefs()).toEqual([
      { type: 'image', role: 'reference', url: 'https://tunnel/ref-1.jpg?t=x' },
    ]);
  });

  it('没有公网基址、参考图是 aigc 产物：改用 aigc 的产物地址提交', async () => {
    mockMedia.publicAssetUrl.mockResolvedValue(null);
    await processor.process(job);
    expect(mockAigc.getTask).toHaveBeenCalledWith('task-ref');
    expect(submittedRefs()).toEqual([
      {
        type: 'image',
        role: 'reference',
        url: 'https://assets.example/ref-1.jpg',
      },
    ]);
    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
  });

  it('混合引用：图 / 视频 / 音频各按自己的类型提交，视频与音频恒为 reference', async () => {
    const videoTarget = {
      ...target,
      model: 'seedance-2',
      channel: 'byteplus',
      referenceVersionIds: ['img-1', 'vid-1', 'aud-1'],
      generation: { ...target.generation, type: 'video' },
    };
    refTypes = { 'vid-1': 'video', 'aud-1': 'audio' };
    mockPrisma.mediaVersion.findUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'v2'
            ? videoTarget
            : { ...ref, id: where.id, url: `https://cdn/${where.id}` },
        ),
    );
    await processor.process(job);
    expect(submittedRefs()).toEqual([
      { type: 'image', role: 'reference', url: 'https://cdn/img-1' },
      { type: 'video', role: 'reference', url: 'https://cdn/vid-1' },
      { type: 'audio', role: 'reference', url: 'https://cdn/aud-1' },
    ]);
  });

  it('i2v-only 模型：只取第一张图作首帧，多出的图不等待也不提交', async () => {
    const i2vTarget = {
      ...target,
      model: 'seedance-1.5-pro',
      channel: 'byteplus',
      referenceVersionIds: ['img-1', 'img-2'],
      generation: { ...target.generation, type: 'video' },
    };
    mockPrisma.mediaVersion.findUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'v2'
            ? i2vTarget
            : { ...ref, id: where.id, url: `https://cdn/${where.id}` },
        ),
    );
    await processor.process(job);
    expect(submittedRefs()).toEqual([
      { type: 'image', role: 'first_frame', url: 'https://cdn/img-1' },
    ]);
    const waited = mockPrisma.mediaVersion.findUnique.mock.calls.map(
      ([arg]) => arg.where.id,
    );
    expect(waited).not.toContain('img-2');
  });

  it('没有公网基址、参考图也不是 aigc 产物：判失败并说明原因，不提交', async () => {
    mockMedia.publicAssetUrl.mockResolvedValue(null);
    mockPrisma.mediaVersion.findUnique.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'v2' ? target : { ...ref, providerTaskId: null },
        ),
    );
    await processor.process(job);
    expect(mockAigc.submit).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).toHaveBeenCalledWith(
      'v2',
      'g2',
      'c1',
      'image',
      expect.stringContaining('没有公网地址'),
      'failed',
    );
  });
});

describe('MediaProcessor.process（concat）', () => {
  const version = {
    id: 'v3',
    referenceVersionIds: ['a', 'b'],
    generation: { id: 'g3', conversationId: 'c1', type: 'video' },
  };
  // 源版本：每段先经 waitForRef 等到 done 再取文件（源可能还在生成，见 runConcat）
  let sources: Record<string, Record<string, unknown>[]>;
  const mockPrisma = {
    mediaVersion: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'v3'
            ? version
            : // 每查一次取下一个状态，查到最后一个就一直是它
              sources[where.id].length > 1
              ? sources[where.id].shift()
              : sources[where.id][0],
        ),
      ),
      update: jest.fn(),
    },
  };
  const mockMedia = { settleFailed: jest.fn() };
  let processor: MediaProcessor;
  let dir: string;

  beforeEach(async () => {
    sources = {
      a: [
        { id: 'a', status: 'done', filePath: null, url: 'https://cdn/a.mp4' },
      ],
      b: [{ id: 'b', status: 'done', filePath: 'b.mp4', url: null }],
    };
    dir = mkdtempSync(join(tmpdir(), 'media-proc-'));
    process.env.MEDIA_DATA_DIR = dir;
    const module = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: { publish: jest.fn() } },
        { provide: AigcService, useValue: {} },
        { provide: MediaService, useValue: mockMedia },
        { provide: MEDIA_ABORTS, useValue: new AbortRegistry() },
        { provide: MEDIA_PAUSES, useValue: new AbortRegistry() },
      ],
    }).compile();
    processor = module.get(MediaProcessor);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.MEDIA_DATA_DIR;
  });

  it('只有 CDN 地址的源先下到临时目录，按 ids 顺序拼接，拼完删临时文件', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(Buffer.from('VIDEO-A'), { status: 200 }));
    let seen: { paths: string[]; first: string } | null = null;
    jest.mocked(concatVideos).mockImplementation((absPaths: string[]) => {
      seen = { paths: absPaths, first: readFileSync(absPaths[0]).toString() };
      return Promise.resolve('copy');
    });

    const job = { name: 'concat', data: { versionId: 'v3' } } as Job<{
      versionId: string;
    }>;
    await processor.process(job);

    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledWith(
      'https://cdn/a.mp4',
      expect.anything(),
    );
    expect(seen).not.toBeNull();
    const { paths, first } = seen!;
    expect(paths[0]).toMatch(/media-concat-.*[\\/]a\.mp4$/);
    expect(first).toBe('VIDEO-A');
    expect(paths[1]).toBe(join(dir, 'b.mp4'));
    expect(existsSync(paths[0])).toBe(false);
    expect(mockPrisma.mediaVersion.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'done', filePath: 'v3.mp4' }),
      }),
    );
  });

  it('源还在生成：等它 done 了再拼（画布上整条链一起触发）', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(Buffer.from('VIDEO-A'), { status: 200 }));
    jest.mocked(concatVideos).mockResolvedValue('copy');
    sources.b = [
      { id: 'b', status: 'queued', filePath: null, url: null },
      { id: 'b', status: 'generating', filePath: null, url: null },
      { id: 'b', status: 'done', filePath: 'b.mp4', url: null },
    ];
    // 轮询间隔压到 1ms，其余照真实逻辑走
    const real = processor.waitForRef.bind(processor);
    jest
      .spyOn(processor, 'waitForRef')
      .mockImplementation((id, _interval, timeout, signal) =>
        real(id, 1, timeout, signal),
      );

    await processor.process({
      name: 'concat',
      data: { versionId: 'v3' },
    } as Job<{ versionId: string }>);

    expect(processor.waitForRef).toHaveBeenCalledTimes(2);
    expect(concatVideos).toHaveBeenCalledWith(
      [expect.stringMatching(/a\.mp4$/), join(dir, 'b.mp4')],
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(mockPrisma.mediaVersion.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'done' }),
      }),
    );
  });

  it('源失败了：拼接跟着失败，不调 ffmpeg', async () => {
    sources.b = [{ id: 'b', status: 'failed', filePath: null, url: null }];
    jest.mocked(concatVideos).mockClear();

    await processor.process({
      name: 'concat',
      data: { versionId: 'v3' },
    } as Job<{ versionId: string }>);

    expect(concatVideos).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).toHaveBeenCalled();
  });
});

describe('MediaProcessor.process（mock）', () => {
  // 标成通用的参数表：音频版本的参数里没有 aspect_ratio
  const videoParams: Record<string, string> = { aspect_ratio: '9:16' };
  const versionRow = {
    id: 'v9',
    prompt: '晨光里旋转的矿泉水',
    model: 'seedance-2',
    channel: 'byteplus',
    params: videoParams,
    referenceVersionIds: ['r1'],
    mock: true,
    generation: { id: 'g9', conversationId: 'c1', type: 'video' },
  };
  const refRow = {
    id: 'r1',
    status: 'done',
    filePath: 'r1.png',
    url: null,
    generationId: 'g1',
    generation: { type: 'image' },
  };
  const mockPrisma = {
    mediaVersion: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === 'v9' ? versionRow : refRow),
      ),
      findMany: jest.fn().mockResolvedValue([refRow]),
      update: jest.fn(),
    },
    canvasNode: {
      findMany: jest.fn().mockResolvedValue([
        { mediaGenerationId: 'g9', label: '镜头2' },
        { mediaGenerationId: 'g1', label: '镜头1' },
      ]),
    },
  };
  const mockStream = { publish: jest.fn() };
  const mockMedia = { settleFailed: jest.fn() };
  const submit = jest.fn();
  const prepareSubmission = jest.fn().mockResolvedValue({
    config: {
      channel: 'byteplus',
      model: 'seedance-2',
      params: { aspect_ratio: '9:16', duration: '6', with_audio: 'true' },
    },
    references: [],
    kept: [true],
  });
  let processor: MediaProcessor;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: StreamService, useValue: mockStream },
        { provide: AigcService, useValue: { submit, prepareSubmission } },
        { provide: MediaService, useValue: mockMedia },
        { provide: MEDIA_ABORTS, useValue: new AbortRegistry() },
        { provide: MEDIA_PAUSES, useValue: new AbortRegistry() },
      ],
    }).compile();
    processor = module.get(MediaProcessor);
  });

  afterEach(() => jest.clearAllMocks());

  it('音频生成节点：不调 aigc，出一段占位音频（不渲染画面），落本地 wav 并推 done', async () => {
    const audioVersion = {
      ...versionRow,
      id: 'va',
      prompt: '清晨，城市慢慢醒来。',
      model: 'seed-audio-1.0',
      params: {},
      referenceVersionIds: [],
      generation: { id: 'ga', conversationId: 'c1', type: 'audio' },
    };
    mockPrisma.mediaVersion.findUnique.mockImplementationOnce(() =>
      Promise.resolve(audioVersion),
    );
    prepareSubmission.mockResolvedValueOnce({
      config: { channel: 'byteplus', model: 'seed-audio-1.0', params: {} },
      references: [],
      kept: [],
    });

    await processor.process({
      name: 'generate',
      data: { versionId: 'va' },
    } as Job<{ versionId: string }>);

    expect(submit).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
    expect(prepareSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audio', references: [] }),
    );
    expect(renderMockAudio).toHaveBeenCalledWith(
      expect.stringContaining('va.wav'),
      4,
      expect.anything(),
    );
    expect(renderMockImage).not.toHaveBeenCalled();
    expect(renderMockVideo).not.toHaveBeenCalled();
    expect(mockPrisma.mediaVersion.update).toHaveBeenLastCalledWith({
      where: { id: 'va' },
      data: expect.objectContaining({
        status: 'done',
        filePath: 'va.wav',
        model: 'seed-audio-1.0',
      }),
    });
  });

  it('不调 aigc：等上游就绪 → 按真实规则收窄 → 渲染占位视频 → 落本地文件并推 done', async () => {
    await processor.process({
      name: 'generate',
      data: { versionId: 'v9' },
    } as Job<{ versionId: string }>);

    expect(submit).not.toHaveBeenCalled();
    expect(mockMedia.settleFailed).not.toHaveBeenCalled();
    // 依赖是真的：上游 r1 照常经 waitForRef 查库
    expect(mockPrisma.mediaVersion.findUnique).toHaveBeenCalledWith({
      where: { id: 'r1' },
    });
    expect(prepareSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'video',
        references: [{ type: 'image', role: 'reference', url: '' }],
      }),
    );
    // 画面上印的是节点标题、实际生效的档位与引用的上游
    expect(renderMockImage).toHaveBeenCalledWith(
      expect.stringContaining('frame.png'),
      {
        title: '镜头2',
        lines: [
          'seedance-2 · 9:16 · 6 · true',
          'refs: 镜头1 (image)',
          '晨光里旋转的矿泉水',
        ],
      },
      { width: 406, height: 720 },
    );
    expect(renderMockVideo).toHaveBeenCalledWith(
      expect.stringContaining('v9.mp4'),
      expect.stringContaining('frame.png'),
      6,
      true,
      expect.anything(),
    );
    expect(mockPrisma.mediaVersion.update).toHaveBeenLastCalledWith({
      where: { id: 'v9' },
      data: expect.objectContaining({
        status: 'done',
        filePath: 'v9.mp4',
        params: { aspect_ratio: '9:16', duration: '6', with_audio: 'true' },
      }),
    });
    expect(mockStream.publish).toHaveBeenLastCalledWith(
      'c1',
      expect.objectContaining({
        payload: expect.objectContaining({ status: 'done' }),
      }),
    );
  });
});
