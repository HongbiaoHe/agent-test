import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  canStreamCopy,
  type ClipInfo,
  concatCopyArgs,
  concatFilterArgs,
  concatListContent,
  concatVideos,
  ffmpegBin,
  ffmpegMessage,
  ffprobeBin,
  parseClipInfo,
  probeClip,
} from './video-concat';

const run = promisify(execFile);

describe('concatListContent', () => {
  it('每行一个 file，路径用单引号包住', () => {
    expect(concatListContent(['/m/a.mp4', '/m/b.mp4'])).toBe(
      "file '/m/a.mp4'\nfile '/m/b.mp4'\n",
    );
  });

  it('路径里的单引号按 ffmpeg 的写法转义', () => {
    expect(concatListContent(["/m/it's.mp4"])).toBe("file '/m/it'\\''s.mp4'\n");
  });
});

describe('concatCopyArgs', () => {
  it('流拷贝：不重编码', () => {
    expect(concatCopyArgs('/t/l.txt', '/t/o.mp4')).toEqual([
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      '/t/l.txt',
      '-c',
      'copy',
      '/t/o.mp4',
    ]);
  });
});

const h264: ClipInfo = {
  duration: 6,
  video: {
    codec: 'h264',
    profile: 'High',
    width: 1920,
    height: 1080,
    pixFmt: 'yuv420p',
    frameRate: '30/1',
    timeBase: '1/15360',
  },
  audio: { codec: 'aac', sampleRate: 44100, channels: 2 },
};
const hevc: ClipInfo = {
  duration: 6.04,
  video: {
    codec: 'hevc',
    profile: 'Main 10',
    width: 1920,
    height: 1080,
    pixFmt: 'yuv420p10le',
    frameRate: '24/1',
    timeBase: '1/12288',
  },
  audio: { codec: 'aac', sampleRate: 32000, channels: 2 },
};

describe('parseClipInfo', () => {
  it('从 ffprobe 的 JSON 里取视频 / 音频参数与时长；采样率、时长是字符串也认', () => {
    const json = JSON.stringify({
      format: { duration: '6.038000' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          profile: 'High',
          width: 1920,
          height: 1080,
          pix_fmt: 'yuv420p',
          r_frame_rate: '30/1',
          time_base: '1/15360',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          sample_rate: '44100',
          channels: 2,
        },
      ],
    });
    expect(parseClipInfo(json)).toEqual({ ...h264, duration: 6.038 });
  });

  it('没有音轨：audio 为 null；没有视频流：抛错', () => {
    const video = {
      codec_type: 'video',
      codec_name: 'h264',
      width: 320,
      height: 240,
    };
    expect(
      parseClipInfo(
        JSON.stringify({ format: { duration: '1' }, streams: [video] }),
      ).audio,
    ).toBeNull();
    expect(() =>
      parseClipInfo(
        JSON.stringify({
          format: { duration: '1' },
          streams: [{ codec_type: 'audio' }],
        }),
      ),
    ).toThrow('没有视频流');
  });
});

describe('canStreamCopy', () => {
  it('各段参数完全一致才能流拷贝', () => {
    expect(canStreamCopy([h264, { ...h264, duration: 3 }])).toBe(true);
  });

  it('编码、帧率、时间基、采样率、有没有音轨——任何一项不同都不行', () => {
    expect(canStreamCopy([h264, h264, hevc, hevc])).toBe(false);
    expect(
      canStreamCopy([
        h264,
        { ...h264, video: { ...h264.video, frameRate: '24/1' } },
      ]),
    ).toBe(false);
    expect(
      canStreamCopy([
        h264,
        { ...h264, video: { ...h264.video, timeBase: '1/12288' } },
      ]),
    ).toBe(false);
    expect(
      canStreamCopy([
        h264,
        { ...h264, audio: { codec: 'aac', sampleRate: 32000, channels: 2 } },
      ]),
    ).toBe(false);
    expect(canStreamCopy([h264, { ...h264, audio: null }])).toBe(false);
  });
});

describe('concatFilterArgs', () => {
  it('每段统一成第一段的尺寸与帧率、同一种音频格式，用 concat 滤镜重编码；没有音轨的补等长静音', () => {
    const args = concatFilterArgs(
      ['/t/a.mp4', '/t/b.mp4', '/t/c.mp4'],
      [h264, hevc, { ...hevc, duration: 2.5, audio: null }],
      '/t/o.mp4',
    );
    expect(args.slice(0, 7)).toEqual([
      '-y',
      '-i',
      '/t/a.mp4',
      '-i',
      '/t/b.mp4',
      '-i',
      '/t/c.mp4',
    ]);
    const filter = args[args.indexOf('-filter_complex') + 1];
    expect(filter).toContain(
      '[1:v:0]scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30/1,format=yuv420p,setpts=PTS-STARTPTS[v1]',
    );
    expect(filter).toContain(
      '[1:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a1]',
    );
    expect(filter).toContain(
      'anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=2.5[a2]',
    );
    expect(filter).toContain(
      '[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a]',
    );
    expect(args).toEqual(
      expect.arrayContaining([
        '-map',
        '[v]',
        '[a]',
        'libx264',
        'yuv420p',
        'aac',
      ]),
    );
    expect(args.at(-1)).toBe('/t/o.mp4');
    expect(args).not.toContain('copy');
  });
});

describe('ffmpegBin', () => {
  it('缺省 ffmpeg，可用 FFMPEG_PATH 指到别处', () => {
    const prev = process.env.FFMPEG_PATH;
    delete process.env.FFMPEG_PATH;
    expect(ffmpegBin()).toBe('ffmpeg');
    process.env.FFMPEG_PATH = '/opt/homebrew/bin/ffmpeg';
    expect(ffmpegBin()).toBe('/opt/homebrew/bin/ffmpeg');
    if (prev === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = prev;
  });
});

describe('ffprobeBin', () => {
  it('缺省 ffprobe；FFMPEG_PATH 指到别处时取它旁边的；FFPROBE_PATH 优先', () => {
    const prev = {
      ffmpeg: process.env.FFMPEG_PATH,
      ffprobe: process.env.FFPROBE_PATH,
    };
    delete process.env.FFMPEG_PATH;
    delete process.env.FFPROBE_PATH;
    expect(ffprobeBin()).toBe('ffprobe');
    process.env.FFMPEG_PATH = '/opt/homebrew/bin/ffmpeg';
    expect(ffprobeBin()).toBe('/opt/homebrew/bin/ffprobe');
    process.env.FFPROBE_PATH = '/custom/ffprobe';
    expect(ffprobeBin()).toBe('/custom/ffprobe');
    for (const [key, value] of [
      ['FFMPEG_PATH', prev.ffmpeg],
      ['FFPROBE_PATH', prev.ffprobe],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
});

describe('ffmpegMessage', () => {
  it('优先取 stderr 末尾几行（ffmpeg 的报错在最后）', () => {
    const err = { stderr: 'l1\nl2\nl3\nl4\nl5\nl6' };
    expect(ffmpegMessage(err)).toBe('l3\nl4\nl5\nl6');
  });

  it('没有 stderr 时退回 Error.message', () => {
    expect(ffmpegMessage(new Error('boom'))).toBe('boom');
  });
});

/**
 * 真跑 ffmpeg（本机装了才跑）：复现「不同模型产出的片段拼在一起，播到参数变了的那一段就停」。
 * 前两段 H.264 / 30 帧 / 44.1k，后一段换一种编码（mpeg4）/ 24 帧 / 32k——流拷贝会把后一段原样塞进
 * 按第一段参数声明的流里，ffmpeg 不报错但文件从那一段起解不出来。
 */
describe('concatVideos（真跑 ffmpeg）', () => {
  let dir: string;
  let available = true;
  const clip = async (
    name: string,
    codec: string[],
    fps: number,
    rate: number,
    color: string,
  ) => {
    const out = join(dir, name);
    await run(ffmpegBin(), [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=320x240:r=${fps}:d=2`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=${rate}:duration=2`,
      ...codec,
      '-c:a',
      'aac',
      '-shortest',
      out,
    ]);
    return out;
  };
  /** 整条解一遍：解得出的视频帧数 + 解码过程中的报错 */
  const decode = async (file: string) => {
    const { stdout } = await run(ffprobeBin(), [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-count_frames',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      file,
    ]);
    const { stderr } = await run(ffmpegBin(), [
      '-v',
      'error',
      '-i',
      file,
      '-f',
      'null',
      '-',
    ]);
    return { frames: Number(stdout.trim()), errors: stderr.trim() };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'video-concat-'));
    try {
      await run(ffmpegBin(), ['-version']);
      await run(ffprobeBin(), ['-version']);
    } catch {
      available = false;
    }
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('参数一致：流拷贝，时长 = 各段之和', async () => {
    if (!available) return;
    const h264Args = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
    const a = await clip('same-a.mp4', h264Args, 30, 44100, 'red');
    const b = await clip('same-b.mp4', h264Args, 30, 44100, 'blue');
    const out = join(dir, 'same-out.mp4');
    expect(await concatVideos([a, b], out, join(dir, 'same.txt'))).toBe('copy');
    const info = await probeClip(out);
    expect(info.duration).toBeGreaterThan(3.8);
    expect(info.duration).toBeLessThan(4.3);
    expect((await decode(out)).errors).toBe('');
  }, 60_000);

  it('编码 / 帧率 / 采样率不同：改用滤镜重编码，成片时长对、整条都解得出来', async () => {
    if (!available) return;
    const a = await clip(
      'mix-a.mp4',
      ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'],
      30,
      44100,
      'red',
    );
    const b = await clip(
      'mix-b.mp4',
      ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'],
      30,
      44100,
      'green',
    );
    const c = await clip(
      'mix-c.mp4',
      ['-c:v', 'mpeg4', '-q:v', '5'],
      24,
      32000,
      'blue',
    );
    expect(canStreamCopy([await probeClip(a), await probeClip(c)])).toBe(false);
    const out = join(dir, 'mix-out.mp4');
    expect(await concatVideos([a, b, c], out, join(dir, 'mix.txt'))).toBe(
      'encode',
    );
    const info = await probeClip(out);
    expect(info.video).toMatchObject({
      codec: 'h264',
      width: 320,
      height: 240,
      frameRate: '30/1',
    });
    expect(info.audio).toMatchObject({ codec: 'aac', sampleRate: 48000 });
    expect(info.duration).toBeGreaterThan(5.8);
    expect(info.duration).toBeLessThan(6.4);
    // 三段各 2 秒、统一成 30 帧：约 180 帧，全部解得出来
    const decoded = await decode(out);
    expect(decoded.errors).toBe('');
    expect(decoded.frames).toBeGreaterThan(170);
    expect(decoded.frames).toBeLessThan(190);
  }, 120_000);
});
