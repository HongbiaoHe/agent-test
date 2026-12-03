import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);

/** ffmpeg 可执行文件。装在别处时用 FFMPEG_PATH 指过去。 */
export function ffmpegBin(): string {
  return process.env.FFMPEG_PATH ?? 'ffmpeg';
}

/**
 * ffprobe 可执行文件：FFPROBE_PATH 优先；指定了 FFMPEG_PATH 时取它旁边的 ffprobe（两者总是一起装）；否则走 PATH。
 */
export function ffprobeBin(): string {
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  const ffmpeg = process.env.FFMPEG_PATH;
  if (ffmpeg && basename(ffmpeg).startsWith('ffmpeg')) {
    return join(dirname(ffmpeg), basename(ffmpeg).replace('ffmpeg', 'ffprobe'));
  }
  return 'ffprobe';
}

/** 一段视频里决定「能不能直接流拷贝拼在一起」的参数 */
export interface ClipInfo {
  /** 时长（秒）：没有音轨的片段据此补等长静音 */
  duration: number;
  video: {
    codec: string;
    profile: string;
    width: number;
    height: number;
    pixFmt: string;
    /** 帧率，ffprobe 的分数写法，如 `30/1` */
    frameRate: string;
    timeBase: string;
  };
  /** 没有音轨为 null */
  audio: { codec: string; sampleRate: number; channels: number } | null;
}

const probeSchema = z.object({
  format: z.object({ duration: z.coerce.number() }),
  streams: z.array(
    z.object({
      codec_type: z.string(),
      codec_name: z.string().default(''),
      profile: z.string().default(''),
      width: z.number().optional(),
      height: z.number().optional(),
      pix_fmt: z.string().default(''),
      r_frame_rate: z.string().default(''),
      time_base: z.string().default(''),
      sample_rate: z.coerce.number().optional(),
      channels: z.number().optional(),
    }),
  ),
});

/** ffprobe 的 JSON 输出 → ClipInfo；没有视频流时抛错 */
export function parseClipInfo(json: string): ClipInfo {
  const probe = probeSchema.parse(JSON.parse(json));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const a = probe.streams.find((s) => s.codec_type === 'audio');
  if (!v || !v.width || !v.height) throw new Error('片段里没有视频流');
  return {
    duration: probe.format.duration,
    video: {
      codec: v.codec_name,
      profile: v.profile,
      width: v.width,
      height: v.height,
      pixFmt: v.pix_fmt,
      frameRate: v.r_frame_rate,
      timeBase: v.time_base,
    },
    audio: a
      ? {
          codec: a.codec_name,
          sampleRate: a.sample_rate ?? 0,
          channels: a.channels ?? 0,
        }
      : null,
  };
}

export async function probeClip(
  absPath: string,
  signal?: AbortSignal,
): Promise<ClipInfo> {
  const { stdout } = await run(
    ffprobeBin(),
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      absPath,
    ],
    { signal },
  );
  return parseClipInfo(stdout);
}

/**
 * 各段能不能流拷贝拼接：视频的编码 / 档次 / 尺寸 / 像素格式 / 帧率 / 时间基全都一样，音频的编码 / 采样率 /
 * 声道也一样（或者都没有音轨）。有一项不同就不行——concat demuxer 拿第一段的参数当整条流的参数，
 * 后面参数不同的片段会被原样塞进去，ffmpeg **不报错**，产出的文件却从那一段起解不出来。
 */
export function canStreamCopy(clips: readonly ClipInfo[]): boolean {
  const key = (c: ClipInfo) => JSON.stringify([c.video, c.audio]);
  return clips.every((c) => key(c) === key(clips[0]));
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
/** 重编码时统一的音频格式 */
const AUDIO_FORMAT =
  'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';

/**
 * 参数不一致时的拼接：每段各自解码，统一成第一段的尺寸与帧率（等比缩放、补黑边）和同一种音频格式
 * （没有音轨的补等长静音），再用 concat **滤镜**接起来重新编码。慢，但不管各段是什么编码都能得到能播的成片。
 */
export function concatFilterArgs(
  absPaths: readonly string[],
  clips: readonly ClipInfo[],
  outPath: string,
): string[] {
  const W = even(clips[0].video.width);
  const H = even(clips[0].video.height);
  const fps = clips[0].video.frameRate || '30';
  const inputs = absPaths.flatMap((p) => ['-i', p]);
  const filters: string[] = [];
  clips.forEach((clip, i) => {
    filters.push(
      `[${i}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p,setpts=PTS-STARTPTS[v${i}]`,
    );
    filters.push(
      clip.audio
        ? `[${i}:a:0]${AUDIO_FORMAT},asetpts=PTS-STARTPTS[a${i}]`
        : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${clip.duration}[a${i}]`,
    );
  });
  const pads = clips.map((_, i) => `[v${i}][a${i}]`).join('');
  filters.push(`${pads}concat=n=${clips.length}:v=1:a=1[v][a]`);
  return [
    '-y',
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    outPath,
  ];
}

/**
 * concat demuxer 的清单文件内容。
 * 路径用单引号包住，内部的单引号按 ffmpeg 的转义写法拆开（`'\''`）——
 * 我们的文件名是 cuid，不会有引号，但清单是拼字符串生成的，不留这个口子。
 */
export function concatListContent(absPaths: string[]): string {
  return (
    absPaths.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join('\n') +
    '\n'
  );
}

/**
 * concat demuxer + **流拷贝**（-c copy）：几乎瞬间完成且零画质损失，但要求各段的编码参数完全一致
 * （同一个模型产出的片段通常满足）。调用前必须先用 canStreamCopy 确认——参数不一致时 ffmpeg 不会报错。
 */
export function concatCopyArgs(listPath: string, outPath: string): string[] {
  return [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-c',
    'copy',
    outPath,
  ];
}

/**
 * 把若干段视频按给定顺序拼成一个文件。
 * 先探测每一段：参数完全一致才流拷贝（意外失败再重编码）；有任何一项不同（不同模型产出的片段常见：
 * H.264 / HEVC、30 / 24 帧、采样率不同）就各段解码、统一格式后用 concat 滤镜重编码。
 * 都失败则把 ffmpeg 的 stderr 抛出去（写进 version.error 给用户看）。
 */
export async function concatVideos(
  absPaths: string[],
  outPath: string,
  listPath: string,
  signal?: AbortSignal,
): Promise<'copy' | 'encode'> {
  const clips: ClipInfo[] = [];
  for (const p of absPaths) {
    try {
      clips.push(await probeClip(p, signal));
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(
        `读不出片段的参数（${basename(p)}）：${ffmpegMessage(e)}`,
      );
    }
  }
  const encodeWithFilter = async (): Promise<'encode'> => {
    try {
      await run(ffmpegBin(), concatFilterArgs(absPaths, clips, outPath), {
        signal,
        maxBuffer: 16 * 1024 * 1024,
      });
      return 'encode';
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new Error(ffmpegMessage(e));
    }
  };
  if (!canStreamCopy(clips)) return encodeWithFilter();

  await writeFile(listPath, concatListContent(absPaths), 'utf8');
  try {
    await run(ffmpegBin(), concatCopyArgs(listPath, outPath), { signal });
    return 'copy';
  } catch (copyErr) {
    if (signal?.aborted) throw copyErr;
    return encodeWithFilter();
  }
}

/** 从 execFile 的错误里取一段能看的信息：优先 stderr 末尾几行，其次 message。 */
export function ffmpegMessage(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'stderr' in err) {
    const { stderr } = err as { stderr?: unknown };
    if (typeof stderr === 'string' && stderr.trim()) {
      return stderr.trim().split('\n').slice(-4).join('\n');
    }
  }
  return err instanceof Error ? err.message : String(err);
}
