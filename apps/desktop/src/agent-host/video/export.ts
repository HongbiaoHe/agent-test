/**
 * 导出：把剪辑工程（时间线）翻译成一条 ffmpeg 命令并执行。
 *
 * 滤镜图（filter_complex）：
 * - 视频轨每段一路输入（视频用 -ss/-t 在输入端裁剪；图片用 -loop 1 按 duration 循环一帧）：
 *   等比缩放 + 补黑边到输出尺寸、setsar=1、统一 fps 与像素格式；
 *   每段配一路音频：有原声且音量 > 0 → 原声（调音量，apad + atrim 补齐到片段时长）；否则 anullsrc 静音，
 *   保证 concat 时每段音视频都在、时长对齐；
 * - concat 成主视频 + 主音轨；有转场时逐个接缝合并：有转场的接缝画面用 xfade（在 gbrp 上做，与剪辑器 WebGL 预览
 *   同在 RGB 上算同一套公式）、原声用 acrossfade（线性），偏移 = 下一段在成片里的起点；没有转场的接缝两两 concat；
 * - 叠加轨每段一路输入，按轨号从低到高逐个 overlay 到主画面上（enable 限定在它的时间段内，起点用 setpts 平移）：
 *   视频等比缩放后补黑边（整幅盖住下层）；图片等比缩放、四周补透明（透明处与四周透出下层）；
 * - 音频轨每段：atrim 由输入端 -ss/-t 完成 → 音量 → 淡入淡出 → adelay 延到 start → 与主音轨 amix
 *   （normalize=0：不按路数压低音量；duration=first：以主音轨即视频轨长度为准）；叠加轨视频的原声同样延到 start 后混进去；
 * - 字幕：生成 ASS（3 种预设样式）后用 libass 的 subtitles 滤镜烧录；尺寸与断行和预览共用
 *   @agent-test/video-schema 的 subtitleLayout / wrapSubtitle（断行由剪辑器量宽后随导出请求传来）；
 * - 输出：H.264 + yuv420p + AAC，+faststart，-t 截到视频轨总长。
 */
import { spawn } from 'node:child_process';
import {
  clipDuration,
  type LaidOutClip,
  layoutVideoTrack,
  type OverlayClip,
  projectDuration,
  SUBTITLE_FONT_FAMILY,
  SUBTITLE_FONT_HEIGHT_EM,
  subtitleLayout,
  type SubtitleStyle,
  type VideoProject,
} from '@agent-test/video-schema';

/** 混音统一的采样格式 */
const AUDIO_FORMAT = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';

export interface ExportOptions {
  /** 工程里的工作区相对路径 → 本机绝对路径 */
  resolve: (src: string) => string;
  /** 视频片段的素材有没有音轨（ffprobe 读出；没有就补静音） */
  hasAudio: (src: string) => boolean;
  outputPath: string;
  /** null = 按画布原尺寸；否则按该高度等比缩放 */
  height: number | null;
  /** 字幕 ASS 文件路径；工程没有字幕时不用 */
  assPath: string | null;
  /** preview = 审片用的低清快编（ultrafast、低码率）；默认 final */
  quality?: 'final' | 'preview';
}

/** 秒数保留 3 位小数，避免浮点长尾写进命令行 */
function sec(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

function even(n: number): number {
  return Math.max(2, Math.round(n / 2) * 2);
}

/** 输出尺寸：宽高都是偶数（yuv420p 要求）；指定高度时按画布比例缩放 */
export function outputSize(project: Pick<VideoProject, 'canvas'>, height: number | null): { width: number; height: number } {
  const { width, height: h } = project.canvas;
  if (height === null) return { width: even(width), height: even(h) };
  return { width: even((width * height) / h), height: even(height) };
}

/** 滤镜参数值转义：先转义选项值里的 \ ' :，再转义滤镜图层面的 \ ' [ ] , ; */
export function escapeFilterValue(v: string): string {
  return v.replace(/[\\':]/g, (c) => `\\${c}`).replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/** 工程 → ffmpeg 参数（不含 ffmpeg 本身；进度输出参数由执行方追加） */
export function buildExportArgs(project: VideoProject, opts: ExportOptions): string[] {
  if (project.video.length === 0) throw new Error('empty timeline');
  const total = projectDuration(project);
  const { width: W, height: H } = outputSize(project, opts.height);
  const fps = project.canvas.fps;
  const preview = opts.quality === 'preview';
  const inputs: string[] = [];
  const filters: string[] = [];
  let inputIndex = 0;

  const laid = layoutVideoTrack(project);
  const withTransitions = laid.some((l) => l.transitionOut > 0);
  const concatPads: string[] = [];
  project.video.forEach((clip, i) => {
    const dur = clipDuration(clip);
    const k = inputIndex++;
    if (clip.type === 'video') {
      inputs.push('-ss', sec(clip.inPoint), '-t', sec(dur), '-i', opts.resolve(clip.src));
    } else {
      inputs.push('-loop', '1', '-framerate', String(fps), '-t', sec(dur), '-i', opts.resolve(clip.src));
    }
    filters.push(
      `[${k}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=${withTransitions ? 'gbrp' : 'yuv420p'},` +
        `trim=duration=${sec(dur)},setpts=PTS-STARTPTS[v${i}]`,
    );
    filters.push(clipAudioFilter(clip, k, i, dur, opts));
    concatPads.push(`[v${i}][a${i}]`);
  });
  if (withTransitions) {
    const v = joinSeams(laid, 'v', filters, (l) => xfadeFilter(l));
    filters.push(`[${v}]format=yuv420p[vcat]`);
    const a = joinSeams(laid, 'a', filters, (l) => `acrossfade=d=${sec(l.transitionOut)}:c1=tri:c2=tri`);
    filters.push(`[${a}]anull[acat]`);
  } else {
    filters.push(`${concatPads.join('')}concat=n=${project.video.length}:v=1:a=1[vcat][acat]`);
  }

  // 叠加轨：轨号小的先叠（在下面），同一条轨按数组顺序
  let videoOut = 'vcat';
  for (const [n, clip] of visibleOverlays(project, total).entries()) {
    const dur = clipDuration(clip);
    const k = inputIndex++;
    const shift = `trim=duration=${sec(dur)},setpts=PTS-STARTPTS+${sec(clip.start)}/TB`;
    if (clip.type === 'video') {
      inputs.push('-ss', sec(clip.inPoint), '-t', sec(dur), '-i', opts.resolve(clip.src));
      filters.push(
        `[${k}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p,${shift}[ov${n}]`,
      );
    } else {
      inputs.push('-loop', '1', '-framerate', String(fps), '-t', sec(dur), '-i', opts.resolve(clip.src));
      // 先转 rgba 再补边：四周是透明的，图片自带的透明也保留
      filters.push(
        `[${k}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,format=rgba,` +
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1,fps=${fps},${shift}[ov${n}]`,
      );
    }
    const end = Math.min(total, clip.start + dur);
    filters.push(
      `[${videoOut}][ov${n}]overlay=eof_action=pass:format=auto:enable='between(t,${sec(clip.start)},${sec(end)})'[vo${n}]`,
    );
    videoOut = `vo${n}`;
  }
  if (videoOut !== 'vcat') {
    filters.push(`[${videoOut}]format=yuv420p[vover]`);
    videoOut = 'vover';
  }

  const mix = mixAudioTrack(project, total, inputIndex, opts);
  inputs.push(...mix.inputs);
  filters.push(...mix.filters);
  const audioOut = mix.out;

  if (opts.assPath && project.subtitles.cues.some((c) => c.start < total)) {
    filters.push(`[${videoOut}]subtitles=filename=${escapeFilterValue(opts.assPath)}[vsub]`);
    videoOut = 'vsub';
  }

  return [
    ...inputs,
    '-filter_complex',
    filters.join(';'),
    '-map',
    `[${videoOut}]`,
    '-map',
    `[${audioOut}]`,
    '-c:v',
    'libx264',
    '-preset',
    preview ? 'ultrafast' : 'veryfast',
    '-crf',
    preview ? '30' : '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    preview ? '96k' : '192k',
    '-ar',
    '48000',
    '-t',
    sec(total),
    '-movflags',
    '+faststart',
    opts.outputPath,
  ];
}

/** 成片里看得到的叠加片段（起点在成片之内），按叠放顺序：轨号小的在下、同轨按数组顺序 */
function visibleOverlays(project: VideoProject, total: number): OverlayClip[] {
  return project.overlays
    .map((clip, i) => ({ clip, i }))
    .filter(({ clip }) => clip.start < total)
    .sort((a, b) => a.clip.track - b.clip.track || a.i - b.i)
    .map(({ clip }) => clip);
}

/** 第 i 段 → 第 i+1 段的 xfade（偏移 = 下一段在成片里的起点） */
function xfadeFilter(l: LaidOutClip & { next: LaidOutClip }): string {
  const t = l.clip.transition;
  const timing = `duration=${sec(l.transitionOut)}:offset=${sec(l.next.start)}`;
  if (t?.type === 'custom') return `xfade=transition=custom:expr=${escapeFilterValue(t.expr ?? 'A')}:${timing}`;
  return `xfade=transition=${t?.type ?? 'fade'}:${timing}`;
}

/**
 * 把 [<kind>0] [<kind>1] … 逐个接缝合并成一路：有转场的接缝用 join（xfade / acrossfade），没有的用两两 concat。
 * 返回最终的标签。
 */
function joinSeams(
  laid: LaidOutClip[],
  kind: 'v' | 'a',
  filters: string[],
  join: (l: LaidOutClip & { next: LaidOutClip }) => string,
): string {
  let acc = `${kind}0`;
  for (let i = 0; i < laid.length - 1; i++) {
    const l = laid[i];
    const out = `${kind}j${i}`;
    const f =
      l.transitionOut > 0
        ? join({ ...l, next: laid[i + 1] })
        : `concat=n=2:v=${kind === 'v' ? 1 : 0}:a=${kind === 'a' ? 1 : 0}`;
    filters.push(`[${acc}][${kind}${i + 1}]${f}[${out}]`);
    acc = out;
  }
  return acc;
}

/** 视频轨第 i 段的音频：有原声且音量 > 0 用原声（补齐到片段时长），否则同长静音 → [a<i>] */
function clipAudioFilter(
  clip: VideoProject['video'][number],
  k: number,
  i: number,
  dur: number,
  opts: Pick<ExportOptions, 'hasAudio'>,
): string {
  const useSource = clip.type === 'video' && clip.volume > 0 && opts.hasAudio(clip.src);
  return useSource
    ? `[${k}:a]${AUDIO_FORMAT},volume=${clip.volume},apad,atrim=duration=${sec(dur)},asetpts=PTS-STARTPTS[a${i}]`
    : `anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${sec(dur)}[a${i}]`;
}

/** 混进主音轨的一路声音：音频轨的一段，或叠加轨视频的原声 */
interface MixSource {
  src: string;
  start: number;
  inPoint: number;
  duration: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
}

/** 参与混音的声音：音频轨各段 + 叠加轨上有原声的视频；音量为 0 或起点已在成片之外的不参与 */
function mixSources(project: VideoProject, total: number, hasAudio: (src: string) => boolean): MixSource[] {
  const audio = project.audio.map((c) => ({
    src: c.src,
    start: c.start,
    inPoint: c.inPoint,
    duration: c.outPoint - c.inPoint,
    volume: c.volume,
    fadeIn: c.fadeIn,
    fadeOut: c.fadeOut,
  }));
  const overlays = project.overlays.flatMap((c) =>
    c.type === 'video' && hasAudio(c.src)
      ? [{ src: c.src, start: c.start, inPoint: c.inPoint, duration: c.outPoint - c.inPoint, volume: c.volume, fadeIn: 0, fadeOut: 0 }]
      : [],
  );
  return [...audio, ...overlays].filter((m) => m.volume > 0 && m.start < total);
}

/**
 * 各路声音（裁剪 → 音量 → 淡入淡出 → 延到 start）与主音轨 [acat] 混音。
 * 输入编号从 firstInput 起；返回新增的输入参数、滤镜与混音后的标签（没有可混的就是 acat）。
 */
function mixAudioTrack(
  project: VideoProject,
  total: number,
  firstInput: number,
  opts: Pick<ExportOptions, 'resolve' | 'hasAudio'>,
): { inputs: string[]; filters: string[]; out: string } {
  const inputs: string[] = [];
  const filters: string[] = [];
  const mixPads: string[] = [];
  mixSources(project, total, opts.hasAudio).forEach((m, j) => {
    inputs.push('-ss', sec(m.inPoint), '-t', sec(m.duration), '-i', opts.resolve(m.src));
    const chain = [`[${firstInput + j}:a]${AUDIO_FORMAT}`, `volume=${m.volume}`];
    if (m.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${sec(m.fadeIn)}`);
    if (m.fadeOut > 0) chain.push(`afade=t=out:st=${sec(m.duration - m.fadeOut)}:d=${sec(m.fadeOut)}`);
    const delayMs = Math.round(m.start * 1000);
    if (delayMs > 0) chain.push(`adelay=${delayMs}:all=1`);
    filters.push(`${chain.join(',')}[m${j}]`);
    mixPads.push(`[m${j}]`);
  });
  if (!mixPads.length) return { inputs, filters, out: 'acat' };
  filters.push(
    `[acat]${mixPads.join('')}amix=inputs=${mixPads.length + 1}:duration=first:dropout_transition=0:normalize=0[amix]`,
  );
  return { inputs, filters, out: 'amix' };
}

/**
 * 只算成片的混音（不解码画面），接上分析滤镜后输出到 null：给静音段 / 响度检查用。
 * analysis 是接在混音后面的滤镜链（如 `silencedetect=...,ebur128=...`），结果从 stderr 读。
 */
export function buildAudioAnalysisArgs(
  project: VideoProject,
  opts: Pick<ExportOptions, 'resolve' | 'hasAudio'>,
  analysis: string,
): string[] {
  if (project.video.length === 0) throw new Error('empty timeline');
  const total = projectDuration(project);
  const inputs: string[] = [];
  const filters: string[] = [];
  let inputIndex = 0;
  const pads: string[] = [];
  project.video.forEach((clip, i) => {
    const dur = clipDuration(clip);
    const usesInput = clip.type === 'video' && clip.volume > 0 && opts.hasAudio(clip.src);
    const k = usesInput ? inputIndex++ : -1;
    if (usesInput) inputs.push('-ss', sec(clip.inPoint), '-t', sec(dur), '-i', opts.resolve(clip.src));
    filters.push(clipAudioFilter(clip, k, i, dur, opts));
    pads.push(`[a${i}]`);
  });
  const laid = layoutVideoTrack(project);
  if (laid.some((l) => l.transitionOut > 0)) {
    const a = joinSeams(laid, 'a', filters, (l) => `acrossfade=d=${sec(l.transitionOut)}:c1=tri:c2=tri`);
    filters.push(`[${a}]anull[acat]`);
  } else {
    filters.push(`${pads.join('')}concat=n=${project.video.length}:v=0:a=1[acat]`);
  }
  const mix = mixAudioTrack(project, total, inputIndex, opts);
  inputs.push(...mix.inputs);
  filters.push(...mix.filters);
  filters.push(`[${mix.out}]${analysis}[aout]`);
  return [...inputs, '-filter_complex', filters.join(';'), '-map', '[aout]', '-t', sec(total), '-f', 'null', '-'];
}

/** ASS 时间：h:mm:ss.cc */
function assTime(t: number): string {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${h}:${p(m)}:${p(s)}.${p(c)}`;
}

/** 字幕正文：换行 → \N；{ } \ 在 ASS 里是控制字符，换成全角形 */
function assText(text: string): string {
  return text
    .replace(/\\/g, '＼')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .replace(/\r?\n/g, '\\N');
}

/**
 * 3 种预设样式 → ASS Style 行（颜色 &HAABBGGRR，AA=00 不透明）。
 * Fontsize 是字体 (winAscent + winDescent) 的像素高，= CSS 字号 × SUBTITLE_FONT_HEIGHT_EM（见 video-schema/subtitle.ts）。
 */
function assStyle(style: SubtitleStyle, size: { width: number; height: number }): string {
  const l = subtitleLayout(style, size);
  const fontSize = Math.round(l.fontSize * SUBTITLE_FONT_HEIGHT_EM);
  const margin = Math.round(l.margin);
  // Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic,
  // Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
  const base = (border: number, outlineColour: string, backColour: string, out: number, align: number) =>
    `Style: Default,${SUBTITLE_FONT_FAMILY},${fontSize},&H00FFFFFF,&H00FFFFFF,${outlineColour},${backColour},0,0,0,0,100,100,0,0,` +
    `${border},${out},0,${align},${margin},${margin},${margin},1`;
  switch (style) {
    case 'bottom-box':
      // BorderStyle 3 = 不透明底框（libass 用 OutlineColour 画框）：半透明黑底，Outline 即内边距
      return base(3, '&H80000000', '&H80000000', Math.round(l.boxPadding), 2);
    case 'top':
      return base(1, '&H00000000', '&H00000000', Math.round(l.outline), 8);
    case 'bottom-outline':
      return base(1, '&H00000000', '&H00000000', Math.round(l.outline), 2);
  }
}

/**
 * 工程字幕 → ASS 文件内容（PlayRes = 输出尺寸；超出成片的字幕截掉）。
 * wrapped：字幕原文 → 剪辑器断好行的文本（行间 \n）；WrapStyle 2 关掉 libass 自动折行，只按这些行排。
 * 没给某条的断行时按原文输出（只有手动换行）。
 */
export function buildAss(
  project: VideoProject,
  size: { width: number; height: number },
  wrapped: Readonly<Record<string, string>> = {},
): string {
  const total = projectDuration(project);
  const events = project.subtitles.cues
    .filter((c) => c.start < total)
    .map(
      (c) => `Dialogue: 0,${assTime(c.start)},${assTime(Math.min(c.end, total))},Default,,0,0,0,,${assText(wrapped[c.text] ?? c.text)}`,
    );
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${size.width}`,
    `PlayResY: ${size.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    assStyle(project.subtitles.style, size),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

export interface FfmpegRun {
  /** 结束：成功 resolve；失败 reject（message 含退出码与 stderr 末尾几行）；被 cancel 时 resolve('cancelled') */
  done: Promise<'done' | 'cancelled'>;
  cancel: () => void;
}

export class FfmpegError extends Error {
  constructor(
    readonly code: number | null,
    readonly detail: string,
  ) {
    super(`ffmpeg exited with code ${code}: ${detail}`);
  }
}

const STDERR_TAIL_LINES = 8;

/**
 * 跑 ffmpeg：-progress pipe:1 解析 out_time_us（老版本叫 out_time_ms，单位其实也是微秒），
 * 按总时长算 0～1 进度回调；stderr 只保留末尾几行用于报错。
 */
export function runFfmpeg(
  ffmpeg: string,
  args: string[],
  totalSeconds: number,
  onProgress: (progress: number) => void,
): FfmpegRun {
  const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cancelled = false;
  let stdoutBuf = '';
  let stderrTail: string[] = [];
  let stderrBuf = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim());
      if (m && totalSeconds > 0) onProgress(Math.min(0.99, Number(m[1]) / 1e6 / totalSeconds));
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrBuf += chunk;
    const lines = stderrBuf.split(/\r?\n|\r/);
    stderrBuf = lines.pop() ?? '';
    stderrTail = [...stderrTail, ...lines.filter((l) => l.trim())].slice(-STDERR_TAIL_LINES);
  });

  const done = new Promise<'done' | 'cancelled'>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (cancelled) return resolve('cancelled');
      if (code === 0) return resolve('done');
      const tail = [...stderrTail, stderrBuf].filter((l) => l.trim()).slice(-STDERR_TAIL_LINES);
      reject(new FfmpegError(code, tail.join('\n')));
    });
  });
  return {
    done,
    cancel: () => {
      cancelled = true;
      child.kill('SIGKILL');
    },
  };
}
