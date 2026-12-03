/**
 * 视频剪辑器端到端（素材用打包的 ffmpeg 现场生成：testsrc 画面 + sine 音频）：
 * 1. 真实模型：agent 调 create_video_project → 对话里的工程卡片 → 倒计时 5 秒自动在对话右侧侧栏打开剪辑器（可取消）→
 *    三轨片段齐全，工程文件可解析；
 * 2. 工作区面板打开工程 → 改出点 / 原声音量 / 加字幕改文本 / 字幕样式 / 背景音乐淡入 → 自动保存落盘 → ⌘Z 撤销一步再落盘；
 * 3. 预览：播放 1 秒后暂停时间前进；<video>/<audio> 经 spark-preview:// 真正载入（含 Range 206）；字幕按时间显示；
 * 4. 导入本机音频为背景音乐：出现在音频轨，文件复制进 media/imports/；
 * 5. 外部修改：无本地改动时自动重载；有未保存改动时冲突提示条，「重新加载」/「保留我的修改」落盘正确；
 * 6. 损坏工程（非法 JSON / schema 不过）：报错页列出问题，不白屏；
 * 7. 导出 720p：进度走完，ffprobe 校验时长 / 音轨 / 高度；再导一次立即取消：状态已取消、无残留文件；
 * 8. 时间线直接编辑：缩放（按钮 / ⌘ 滚轮 / 适应宽度）、拖右边裁剪、拖音频吸附到片段边、拖拽换位 + ⌘Z、
 *    播放头处分割（S）、复制（⌘D）、删除（Delete），每步落盘且工程可解析；
 * 9. 字幕导出与预览一致：长中英混排字幕在三种样式下，导出成片的帧与预览画布截图逐行比对（行数、每行上下左右边界）；
 * 10. 检查与撤销：规则问题实时显示并跳转、审片结果标记与过期、外部修改进撤销栈、撤销 agent 修改（快照）、音频用途；
 * 11. 转场：接缝里从 46 种内置转场选、落盘、成片变短；预览（WebGL）与导出（xfade）在转场中途同一帧逐点比对，内置与自创表达式各一次。
 * 12. 视频轨预览帧：抽帧拼图平铺在片段上，随缩放与入点变化。
 * 每个用例自建临时目录与素材（失败重跑时也是干净的前置状态）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { parseProject, projectFingerprint, type ReviewFile, type VideoProject } from '@agent-test/video-schema';
import { type ElectronApplication, expect, type Locator, type Page, test } from '@playwright/test';
import { z } from 'zod';
import { apiKey, launch, newChat, saveGoogleKey, screens, sendAndWait, stubOpenDialog, tempDirs, waitTurn } from './helpers';

const req = createRequire(__filename);
const FFMPEG = z.string().parse(req('ffmpeg-static'));
const FFPROBE = z.object({ path: z.string() }).parse(req('ffprobe-static')).path;

// ---------- 素材与工程文件 ----------

function ffmpeg(args: string[], out: string): void {
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, out]);
}

/** testsrc 画面 + 正弦原声的 mp4 */
function makeVideo(out: string, seconds: number, freq: number): void {
  ffmpeg(
    [
      '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=30:duration=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    ],
    out,
  );
}

function makeAudio(out: string, seconds: number): void {
  ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=880:sample_rate=48000:duration=${seconds}`, '-c:a', 'aac'], out);
}

const probeSchema = z.object({
  streams: z.array(z.object({ codec_type: z.string(), height: z.number().optional() })),
  format: z.object({ duration: z.string() }),
});

function ffprobe(file: string) {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], {
    encoding: 'utf8',
  });
  return probeSchema.parse(JSON.parse(out));
}

function durationOf(file: string): number {
  return Number(ffprobe(file).format.duration);
}

interface MediaSet {
  a: string;
  b: string;
  music: string;
}

/** 在工作区 media/ 下生成两段视频 + 一段音乐（秒数可调），返回工作区相对路径 */
function makeMedia(ws: string, sec: { a: number; b: number; music: number } = { a: 3, b: 2, music: 5 }): MediaSet {
  const media = { a: 'media/a.mp4', b: 'media/b.mp4', music: 'media/music.m4a' };
  makeVideo(join(ws, media.a), sec.a, 440);
  makeVideo(join(ws, media.b), sec.b, 660);
  makeAudio(join(ws, media.music), sec.music);
  return media;
}

/** 两段视频首尾相接 + 一段背景音乐 + 两条字幕（0–1.5 第一句、1.5–3 第二句）；出点按 ffprobe 读的真实时长 */
function demoProject(ws: string, media: MediaSet, name = '演示工程'): VideoProject {
  const da = durationOf(join(ws, media.a));
  const db = durationOf(join(ws, media.b));
  const dm = durationOf(join(ws, media.music));
  return {
    version: 1,
    name,
    canvas: { width: 320, height: 240, fps: 30 },
    video: [
      { id: 'v1', type: 'video', src: media.a, sourceDuration: da, inPoint: 0, outPoint: da, volume: 1, width: 320, height: 240 },
      { id: 'v2', type: 'video', src: media.b, sourceDuration: db, inPoint: 0, outPoint: db, volume: 1, width: 320, height: 240 },
    ],
    overlays: [],
    audio: [
      { id: 'a1', src: media.music, role: 'music', track: 0, sourceDuration: dm, start: 0, inPoint: 0, outPoint: dm, volume: 0.6, fadeIn: 0, fadeOut: 0 },
    ],
    subtitles: {
      style: 'bottom-outline',
      cues: [
        { id: 's1', start: 0, end: 1.5, text: '第一句' },
        { id: 's2', start: 1.5, end: 3, text: '第二句' },
      ],
    },
  };
}

function writeProject(ws: string, rel: string, project: VideoProject | string): void {
  const abs = join(ws, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, typeof project === 'string' ? project : `${JSON.stringify(project, null, 2)}\n`);
}

/** 读磁盘上的工程并校验（校验不过直接让断言失败） */
function readProject(ws: string, rel: string): VideoProject {
  const parsed = parseProject(JSON.parse(readFileSync(join(ws, rel), 'utf8')));
  if (!parsed.ok) throw new Error(`工程校验不通过：${parsed.issues.join('; ')}`);
  return parsed.project;
}

// ---------- 界面操作 ----------

// 侧栏是带标签的容器：别的标签里的剪辑器还挂着（只是隐藏），所以只认当前可见的那个
const editor = (page: Page) => page.locator('[data-testid="video-editor"]:visible');
const timeline = (page: Page) => page.getByTestId('video-timeline');
const inspector = (page: Page) => page.getByTestId('video-inspector');
const saveState = (page: Page) => page.getByTestId('video-save-state');
const title = (page: Page) => editor(page).getByRole('heading', { level: 1 });
const clipBlock = (page: Page, label: string): Locator => timeline(page).getByRole('button', { name: label, exact: true });

const sidePanel = (page: Page) => page.getByTestId('chat-side-panel');

/**
 * 新建对话 → 工作区文件面板 → 逐级点开目录 → 点工程文件：剪辑器开在对话右侧的侧栏里（对话还在），
 * 再「展开全部」盖住对话区，编辑类用例在与原先整页剪辑器相同的空间里操作
 */
async function openFromPanel(page: Page, rel: string): Promise<void> {
  await page.getByRole('button', { name: '工作区文件', exact: true }).click();
  const sheet = page.getByRole('dialog');
  const parts = rel.split('/');
  for (const dir of parts.slice(0, -1)) await sheet.getByRole('button', { name: dir, exact: true }).click();
  await sheet.getByRole('button', { name: parts[parts.length - 1], exact: true }).click();
  await expect(editor(page)).toBeVisible();
  await expect(page.locator('main[data-view]')).toHaveAttribute('data-view', /^chat:/);
  if ((await sidePanel(page).getAttribute('data-expanded')) !== 'true') {
    await sidePanel(page).getByRole('button', { name: '展开全部' }).click();
    await expect(sidePanel(page)).toHaveAttribute('data-expanded', 'true');
  }
  // 展开后时间线按新宽度重新适配（ResizeObserver 异步）：等比例尺稳定再操作，免得拿到展开前的刻度
  const timelineReady = page.getByTestId('video-timeline');
  if (await timelineReady.isVisible()) {
    await expect
      .poll(async () => {
        const before = await timelinePps(page);
        await page.waitForTimeout(200);
        return (await timelinePps(page)) === before;
      })
      .toBe(true);
  }
}

/** 关掉侧栏里的剪辑器，回到对话 */
async function closeEditor(page: Page): Promise<void> {
  await sidePanel(page).getByRole('button', { name: '关闭侧栏' }).click();
  await expect(editor(page)).toBeHidden();
  await expect(page.locator('main[data-view]')).toHaveAttribute('data-view', /^chat:/);
}

/** 准备好工作区（素材 + 工程）后启动、新建对话并从面板打开工程 */
async function openEditor(
  prefix: string,
  setup: (ws: string) => string,
): Promise<{ app: ElectronApplication; page: Page; ws: string; root: string; rel: string }> {
  const dirs = tempDirs(prefix);
  mkdirSync(dirs.workspace, { recursive: true });
  const rel = setup(dirs.workspace);
  const { app, page } = await launch(dirs);
  await newChat(page);
  await openFromPanel(page, rel);
  return { app, page, ws: dirs.workspace, root: dirs.root, rel };
}

/** WebGL 预览画布上 (fx, fy)（0～1，左上为原点）处的 RGB */
async function glPixel(page: Page, fx: number, fy: number): Promise<[number, number, number]> {
  const rgb = await page.getByTestId('video-gl').evaluate(
    (gl, [x, y]) => {
      if (!(gl instanceof HTMLCanvasElement)) return [0, 0, 0];
      const c = document.createElement('canvas');
      c.width = gl.width;
      c.height = gl.height;
      const ctx = c.getContext('2d');
      if (!ctx) return [0, 0, 0];
      ctx.drawImage(gl, 0, 0);
      const d = ctx.getImageData(Math.floor(x * (gl.width - 1)), Math.floor(y * (gl.height - 1)), 1, 1).data;
      return [d[0], d[1], d[2]];
    },
    [fx, fy],
  );
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0];
}

/** 用播放进度条的键盘操作精确 seek（Home 归零，→ 每次 +0.01 秒），不受时间线像素换算误差影响 */
async function seekExact(page: Page, t: number): Promise<void> {
  // 播放控件那一行（时间显示旁边）的进度条
  const slider = page.getByTestId('video-time').locator('..').getByRole('slider');
  await slider.focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight', { delay: 0 });
  for (let i = 1; i < Math.round(t * 100); i++) await page.keyboard.press('ArrowRight');
}

/** 成片 t 秒那一帧在 (fx, fy)（0～1）处的 RGB */
function exportedPixels(file: string, t: number, W: number, H: number, points: Array<[number, number]>): Array<[number, number, number]> {
  const raw = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return points.map(([fx, fy]) => {
    const o = (Math.floor(fy * (H - 1)) * W + Math.floor(fx * (W - 1))) * 3;
    return [raw[o] ?? 0, raw[o + 1] ?? 0, raw[o + 2] ?? 0];
  });
}

/** 等这次编辑写回磁盘：先离开「已保存」，再回到「已保存」 */
async function waitSaved(page: Page): Promise<void> {
  await expect(saveState(page)).toHaveText('已保存', { timeout: 10_000 });
}

/** 播放控件里的当前时间（秒）：「m:ss.s / m:ss.s」的前半 */
async function currentTime(page: Page): Promise<number> {
  const text = (await page.getByTestId('video-time').textContent()) ?? '';
  const m = /^(\d+):(\d+(?:\.\d+)?)/.exec(text.trim());
  if (!m) throw new Error(`读不出当前时间：${text}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 时间线的每秒像素（缩放） */
async function timelinePps(page: Page): Promise<number> {
  return Number(await page.getByTestId('video-timeline-content').getAttribute('data-pps'));
}

/** 点时间线刻度行的 t 秒处 seek（按当前缩放换算横坐标） */
async function seekTimeline(page: Page, t: number): Promise<void> {
  const box = await page.getByTestId('video-timeline-content').boundingBox();
  if (!box) throw new Error('时间线不可见');
  await page.mouse.click(box.x + t * (await timelinePps(page)), box.y + 6);
}

/** 按住目标中心横向拖 dx 像素（分步移动，触发拖拽阈值）；alt = 按住 Alt 关闭吸附 */
async function dragBy(page: Page, target: Locator, dx: number, opts: { alt?: boolean; beforeUp?: () => Promise<void> } = {}): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error('拖拽目标不可见');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  if (opts.alt) await page.keyboard.down('Alt');
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 5 });
  await page.mouse.move(x + dx, y, { steps: 5 });
  await opts.beforeUp?.();
  await page.mouse.up();
  if (opts.alt) await page.keyboard.up('Alt');
}

function exportsOf(ws: string): string[] {
  const dir = join(ws, 'exports');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** 纯色画面（便于从像素里抠出白色字幕）+ 正弦原声的 mp4 */
function makeSolidVideo(out: string, seconds: number, size: string, color = '0x305090'): void {
  ffmpeg(
    [
      '-f', 'lavfi', '-i', `color=c=${color}:size=${size}:rate=30:duration=${seconds}`,
      '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    ],
    out,
  );
}

/** 一张图（png / mp4 的 at 秒那帧）解码成 w×h 灰度像素 */
function grayPixels(file: string, w: number, h: number, at?: number): Buffer {
  return execFileSync(
    FFMPEG,
    [
      '-hide_banner', '-loglevel', 'error',
      ...(at === undefined ? [] : ['-ss', String(at)]),
      '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-',
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
}

interface TextBand {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** 白字（灰度 > 200）按行聚成文字行：相邻有字的像素行（间隔 ≤ 3）算一行，返回每行的上下左右边界 */
function textBands(px: Buffer, w: number, h: number): TextBand[] {
  const bands: TextBand[] = [];
  let cur: TextBand | null = null;
  let gap = 0;
  for (let y = 0; y < h; y++) {
    let left = -1;
    let right = -1;
    for (let x = 0; x < w; x++) {
      if ((px[y * w + x] ?? 0) > 200) {
        if (left < 0) left = x;
        right = x;
      }
    }
    if (left < 0) {
      if (cur && ++gap > 3) {
        bands.push(cur);
        cur = null;
      }
      continue;
    }
    gap = 0;
    if (cur) {
      cur.bottom = y;
      cur.left = Math.min(cur.left, left);
      cur.right = Math.max(cur.right, right);
    } else cur = { top: y, bottom: y, left, right };
  }
  if (cur) bands.push(cur);
  // 去掉零星噪点（抗锯齿、视频压缩），以及贴着上下边的条带（预览画布圆角外露出的页面底色）
  return bands.filter((b) => b.bottom - b.top >= 3 && b.top > 0 && b.bottom < h - 1);
}

// ---------- 用例 ----------

test('真实模型：create_video_project → 工程卡片 → 倒计时自动打开剪辑器（可取消），三轨齐全、工程文件可解析', async () => {
  test.skip(!apiKey, '需要 SPARK_E2E_GOOGLE_API_KEY');
  const dirs = tempDirs('video-tool');
  mkdirSync(dirs.workspace, { recursive: true });
  makeMedia(dirs.workspace);
  const { app, page } = await launch(dirs);
  await saveGoogleKey(page);
  await newChat(page);

  await sendAndWait(
    page,
    '请只调用一次 create_video_project 工具，参数：name 为「E2E 宣传片」；clips 依次为 {path: "media/a.mp4"} 和 {path: "media/b.mp4"}；' +
      'audio 为 [{path: "media/music.m4a", start: 0}]；subtitles 两条：{start: 0, end: 1.5, text: "第一句"} 和 {start: 1.5, end: 3, text: "第二句"}。' +
      '不要调用其它工具，完成后简单回复即可。',
  );

  const card = page.getByTestId('video-project-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('E2E 宣传片');
  await expect(card).toContainText('0:05.0');
  await expect(card).toContainText('视频 2 段');
  await expect(card).toContainText('音频 1 段');
  await expect(card).toContainText('字幕 2 条');

  // 工程文件落在 videos/ 下且能被 parseProject 解析
  const files = readdirSync(join(dirs.workspace, 'videos')).filter((f) => f.endsWith('.sparkvideo.json'));
  expect(files).toHaveLength(1);
  const project = readProject(dirs.workspace, `videos/${files[0]}`);
  expect(project.name).toBe('E2E 宣传片');
  expect(project.video.map((c) => c.src)).toEqual(['media/a.mp4', 'media/b.mp4']);
  expect(project.audio.map((c) => c.src)).toEqual(['media/music.m4a']);
  expect(project.subtitles.cues.map((c) => c.text)).toEqual(['第一句', '第二句']);

  // 不用点：工具跑完 5 秒后自动在对话右侧的侧栏里打开（不跳走，对话还在旁边）；打开后卡片上的倒计时消失
  await expect(editor(page)).toBeVisible({ timeout: 10_000 });
  await expect(card.getByTestId('auto-open-notice')).toHaveCount(0);
  await expect(page.locator('main[data-view]')).toHaveAttribute('data-view', /^chat:/);
  await expect(page.getByTestId('timeline')).toBeVisible();
  await expect(title(page)).toHaveText('E2E 宣传片');
  // 三轨片段 5 个（不含视频轨接缝上的转场按钮）
  await expect(
    page.getByTestId('video-timeline-content').getByRole('button').and(page.locator(':not([data-testid="transition-seam"])')),
  ).toHaveCount(5);
  for (const label of ['a.mp4', 'b.mp4', 'music.m4a', '第一句', '第二句']) await expect(clipBlock(page, label)).toBeVisible();

  // 关掉侧栏
  await closeEditor(page);

  // 再建一个工程，这次在倒计时里点「取消自动打开」：过了 5 秒也不会打开；之后手动点卡片照常能开
  const input = page.getByLabel('消息');
  await input.fill('请再只调用一次 create_video_project 工具，参数：name 为「E2E 第二条」；clips 为 [{path: "media/b.mp4"}]。不要调用其它工具，完成后简单回复即可。');
  await input.press('Enter');
  const second = page.getByTestId('video-project-card').filter({ hasText: 'E2E 第二条' });
  const notice = second.getByTestId('auto-open-notice');
  await expect(notice).toBeVisible({ timeout: 60_000 });
  await expect(notice).toContainText(/[1-5] 秒后自动打开/);
  await page.screenshot({ path: join(screens, 'video-1b-auto-open-countdown.png') });
  await notice.getByRole('button', { name: '取消自动打开' }).click();
  await expect(notice).toHaveCount(0);
  await waitTurn(page);
  await page.waitForTimeout(6_000);
  await expect(editor(page)).toBeHidden();
  await second.getByRole('button', { name: '打开剪辑器' }).click();
  await expect(editor(page)).toBeVisible();
  await expect(title(page)).toHaveText('E2E 第二条');
  await closeEditor(page);
  await app.close();
});

test('工作区面板打开工程：裁剪 / 原声音量 / 字幕 / 字幕样式 / 淡入，自动保存落盘；⌘Z 撤销一步后再落盘', async () => {
  const { app, page, ws, rel } = await openEditor('video-edit', (ws) => {
    writeProject(ws, 'videos/demo.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/demo.sparkvideo.json';
  });
  await expect(title(page)).toHaveText('演示工程');
  await expect(saveState(page)).toHaveText('已保存');

  // 第一段：出点 2.5、原声音量 0.5
  await clipBlock(page, 'a.mp4').click();
  await inspector(page).getByRole('spinbutton', { name: '出点（秒）' }).fill('2.5');
  await inspector(page).getByRole('spinbutton', { name: '音量' }).fill('0.5');
  // 在播放头（0 秒）处加字幕并改文本
  await editor(page).getByRole('button', { name: '在播放头处添加字幕' }).click();
  await inspector(page).getByRole('textbox', { name: '文本' }).fill('端到端字幕');
  // 字幕样式
  await inspector(page).getByRole('combobox', { name: '字幕样式' }).click();
  await page.getByRole('option', { name: '底部 · 白字半透明底' }).click();
  // 背景音乐淡入 1.5 秒
  await clipBlock(page, 'music.m4a').click();
  await inspector(page).getByRole('spinbutton', { name: '淡入（秒）' }).fill('1.5');

  await expect
    .poll(() => {
      const p = readProject(ws, rel);
      return {
        out: p.video[0].type === 'video' ? p.video[0].outPoint : null,
        volume: p.video[0].type === 'video' ? p.video[0].volume : null,
        cues: p.subtitles.cues.map((c) => c.text),
        style: p.subtitles.style,
        fadeIn: p.audio[0].fadeIn,
      };
    }, { timeout: 10_000 })
    .toEqual({ out: 2.5, volume: 0.5, cues: ['第一句', '端到端字幕', '第二句'], style: 'bottom-box', fadeIn: 1.5 });
  await waitSaved(page);
  await expect(clipBlock(page, '端到端字幕')).toBeVisible();
  await page.screenshot({ path: join(screens, 'video-1-editor.png') });

  // 焦点离开输入框后 ⌘Z：撤销最后一步（淡入），其余改动保留
  await page.getByTestId('video-canvas').click();
  await page.keyboard.press('Meta+z');
  await expect(inspector(page).getByRole('spinbutton', { name: '淡入（秒）' })).toHaveValue('0');
  await expect.poll(() => readProject(ws, rel).audio[0].fadeIn, { timeout: 10_000 }).toBe(0);
  await waitSaved(page);
  const after = readProject(ws, rel);
  expect(after.subtitles.style).toBe('bottom-box');
  expect(after.subtitles.cues).toHaveLength(3);
  expect(after.video[0].type === 'video' && after.video[0].outPoint).toBe(2.5);
  await app.close();
});

test('侧栏里的剪辑器：在对话那边按退格不删片段；在剪辑器里选中再按才删；改完立刻关掉侧栏也落盘', async () => {
  const { app, page, ws, rel } = await openEditor('video-side', (ws) => {
    writeProject(ws, 'videos/side.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/side.sparkvideo.json';
  });
  await expect(saveState(page)).toHaveText('已保存');
  const clips = () => readProject(ws, rel).video.length;
  expect(clips()).toBe(2);
  // 收回停靠：对话就在旁边
  await sidePanel(page).getByRole('button', { name: '收起为侧栏' }).click();
  await expect(sidePanel(page)).toHaveAttribute('data-expanded', 'false');

  // 在剪辑器里选中 a.mp4，然后点到对话那边（不是输入框）再按退格：快捷键不归剪辑器，片段不删
  await clipBlock(page, 'a.mp4').click();
  await page.getByText('开始对话').click();
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(1500);
  expect(clips()).toBe(2);
  await expect(clipBlock(page, 'a.mp4')).toBeVisible();

  // 回到剪辑器里再按：删掉；不等自动保存（约 1 秒）立刻关掉侧栏，改动照样写回
  await clipBlock(page, 'a.mp4').click();
  await page.keyboard.press('Backspace');
  await expect(clipBlock(page, 'a.mp4')).toHaveCount(0);
  await closeEditor(page);
  await expect.poll(clips, { timeout: 10_000 }).toBe(1);
  await app.close();
});

test('侧栏多标签：剪辑器和网页同时开着，切换不重载、状态都在；收起是全部一起收起，再打开都还在；逐个关标签', async () => {
  const { app, page } = await openEditor('video-tabs', (ws) => {
    writeProject(ws, 'videos/tabs.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    mkdirSync(join(ws, 'site'), { recursive: true });
    writeFileSync(
      join(ws, 'site', 'index.html'),
      '<!doctype html><meta charset="utf-8"><h1>标签里的网页</h1>' +
        '<button onclick="document.getElementById(\'c\').textContent = ++n">加一</button><span id="c">0</span><script>let n = 0;</script>',
    );
    return 'videos/tabs.sparkvideo.json';
  });
  const side = sidePanel(page);
  const tabs = side.getByRole('tab');
  const activePanel = side.locator('[data-testid="side-tab-panel"][data-active="true"]');
  const frame = () => activePanel.locator('iframe').contentFrame();
  await side.getByRole('button', { name: '收起为侧栏' }).click();
  await expect(tabs).toHaveCount(1);
  await expect(saveState(page)).toHaveText('已保存');
  // 剪辑器里先选中一个片段：一会儿切走再切回来，选中状态和属性面板都要还在
  await clipBlock(page, 'a.mp4').click();
  await expect(inspector(page)).toContainText('a.mp4');

  // 再打开一个网页：多出一个标签，剪辑器只是被藏起来（没有卸载）
  await page.getByRole('button', { name: '工作区文件', exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: 'site', exact: true }).click();
  await sheet.getByRole('button', { name: 'index.html' }).click();
  await sheet.getByRole('button', { name: '预览网页' }).click();
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(frame().getByRole('heading', { name: '标签里的网页' })).toBeVisible();
  await expect(editor(page)).toBeHidden();
  // 只是藏起来，没有卸载
  await expect(page.getByTestId('video-editor')).toHaveCount(1);
  await frame().getByRole('button', { name: '加一' }).click();
  await expect(frame().locator('#c')).toHaveText('1');
  await page.screenshot({ path: join(screens, 'side-tabs-1-site.png') });

  // 切回剪辑器：选中的片段、属性面板、时间线都还在（没有重新加载工程）
  await tabs.nth(0).click();
  await expect(editor(page)).toBeVisible();
  await expect(inspector(page)).toContainText('a.mp4');
  await expect(clipBlock(page, 'a.mp4')).toBeVisible();
  await expect(clipBlock(page, 'b.mp4')).toBeVisible();
  const clipBox = await clipBlock(page, 'a.mp4').boundingBox();
  expect(clipBox?.width ?? 0).toBeGreaterThan(10);
  // 标签栏上高亮的是剪辑器这个标签
  await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'false');
  await expect(side.getByTestId('side-tab').nth(0)).toHaveAttribute('data-active', 'true');
  await page.waitForTimeout(400); // 等标签底色的过渡走完再截图
  await page.screenshot({ path: join(screens, 'side-tabs-2-editor.png') });
  // 切回网页：计数还是 1，没有重新加载
  await tabs.nth(1).click();
  await expect(frame().locator('#c')).toHaveText('1');

  // 收起侧栏：两个标签一起收起；顶栏开关再打开，都还在，网页计数没变
  await side.getByRole('button', { name: '关闭侧栏' }).click();
  await expect(side).toBeHidden();
  await page.getByTestId('side-panel-toggle').click();
  await expect(side).toBeVisible();
  await expect(tabs).toHaveCount(2);
  await expect(frame().locator('#c')).toHaveText('1');

  // 加号：新建标签页；深色主题下看一眼标签栏
  await side.getByRole('button', { name: '新建标签页' }).click();
  await expect(tabs).toHaveCount(3);
  await expect(side.getByTestId('side-panel-launcher')).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(screens, 'side-tabs-3-new-tab-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });

  // 逐个关：关掉当前的新建标签页回到左边的网页；关网页剩剪辑器；全关完侧栏消失
  await side.getByRole('button', { name: '关闭标签页：新建标签页' }).click();
  await expect(tabs).toHaveCount(2);
  await expect(frame().locator('#c')).toHaveText('1');
  await side.getByRole('button', { name: /^关闭标签页：.*index\.html/ }).click();
  await expect(tabs).toHaveCount(1);
  await expect(editor(page)).toBeVisible();
  await side.getByRole('button', { name: /^关闭标签页：/ }).click();
  await expect(side).toHaveCount(0);
  await expect(page.getByTestId('side-panel-toggle')).toHaveAttribute('aria-pressed', 'false');
  await app.close();
});

test('预览：播放 1 秒后暂停时间前进；<video>/<audio> 经 spark-preview:// 载入（支持 Range）；字幕按时间显示', async () => {
  const { app, page } = await openEditor('video-preview', (ws) => {
    writeProject(ws, 'videos/demo.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/demo.sparkvideo.json';
  });
  const canvas = page.getByTestId('video-canvas');
  // 0 秒：第一条字幕
  await expect(page.getByTestId('video-subtitle')).toHaveText('第一句');

  await editor(page).getByRole('button', { name: '播放', exact: true }).click();
  await page.waitForTimeout(1000);
  await editor(page).getByRole('button', { name: '暂停', exact: true }).click();
  const t = await currentTime(page);
  expect(t).toBeGreaterThanOrEqual(0.5);
  expect(t).toBeLessThan(2);

  // 当前槽的 <video> 与背景音乐 <audio> 真正载入了 spark-preview:// 的素材，且可 seek（服务端支持 Range）
  const media = await canvas.evaluate((root) =>
    [...root.querySelectorAll('video, audio')]
      .filter((el): el is HTMLMediaElement => el instanceof HTMLMediaElement && el.currentSrc !== '')
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        src: el.currentSrc,
        readyState: el.readyState,
        seekableEnd: el.seekable.length ? el.seekable.end(0) : 0,
      })),
  );
  const video = media.find((m) => m.tag === 'video' && m.src.endsWith('/media/a.mp4'));
  const audio = media.find((m) => m.tag === 'audio');
  expect(video?.src).toMatch(/^spark-preview:\/\/w-[a-f0-9]{16}\/media\/a\.mp4$/);
  expect(video?.readyState).toBeGreaterThanOrEqual(2);
  expect(video?.seekableEnd).toBeGreaterThan(2.5);
  expect(audio?.src).toMatch(/\/media\/music\.m4a$/);
  expect(audio?.readyState).toBeGreaterThanOrEqual(2);
  expect(audio?.seekableEnd).toBeGreaterThan(4);

  // 协议层：Range 请求返回 206 与正好请求的字节数
  const range = await app.evaluate(async ({ net }, url) => {
    const res = await net.fetch(url, { headers: { Range: 'bytes=0-99' } });
    return { status: res.status, bytes: (await res.arrayBuffer()).byteLength, contentRange: res.headers.get('content-range') };
  }, video?.src ?? '');
  expect(range.status).toBe(206);
  expect(range.bytes).toBe(100);
  expect(range.contentRange).toMatch(/^bytes 0-99\//);

  // seek 到 2 秒：第二条字幕；4 秒：无字幕（工程总长 5 秒）
  await seekTimeline(page, 2);
  await expect(page.getByTestId('video-subtitle')).toHaveText('第二句');
  expect(Math.abs((await currentTime(page)) - 2)).toBeLessThan(0.25);
  await seekTimeline(page, 4);
  await expect(page.getByTestId('video-subtitle')).toHaveCount(0);
  // 4 秒在第二段里：另一个槽载入 b.mp4，WebGL 画布真的画出了画面（素材跨源时没有 CORS 头会是全黑）
  await expect
    .poll(() =>
      canvas.evaluate((root) =>
        [...root.querySelectorAll('video')].some((v) => v.currentSrc.endsWith('/media/b.mp4') && v.readyState >= 2),
      ),
    )
    .toBe(true);
  await expect.poll(() => glPixel(page, 0.5, 0.5).then(([r, g, b]) => r + g + b)).toBeGreaterThan(60);
  await app.close();
});

test('导入本机音频为背景音乐：出现在音频轨，文件复制进 media/imports/，工程落盘', async () => {
  const { app, page, ws, root, rel } = await openEditor('video-import', (ws) => {
    writeProject(ws, 'videos/demo.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/demo.sparkvideo.json';
  });
  const external = join(root, 'outside', 'BGM Track.m4a');
  makeAudio(external, 4);
  await stubOpenDialog(app, [external]);

  await editor(page).getByRole('button', { name: '添加音频' }).click();
  await expect(clipBlock(page, 'bgm-track.m4a')).toBeVisible();
  expect(existsSync(join(ws, 'media/imports/bgm-track.m4a'))).toBe(true);
  await expect
    .poll(() => readProject(ws, rel).audio.map((a) => a.src), { timeout: 10_000 })
    .toEqual(['media/music.m4a', 'media/imports/bgm-track.m4a']);
  await waitSaved(page);
  const imported = readProject(ws, rel).audio[1];
  expect(imported.start).toBe(0);
  expect(imported.outPoint).toBeCloseTo(durationOf(external), 2);
  await app.close();
});

test('外部修改：无本地改动自动重载；有未保存改动出冲突提示，「重新加载」/「保留我的修改」落盘正确', async () => {
  const { app, page, ws, rel } = await openEditor('video-external', (ws) => {
    writeProject(ws, 'videos/demo.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/demo.sparkvideo.json';
  });
  const base = readProject(ws, rel);
  const nameField = () => inspector(page).getByRole('textbox', { name: '工程名' });
  const banner = page.getByTestId('video-conflict');

  // a) 没有本地改动：外部改名 → 静默重载
  writeProject(ws, rel, { ...base, name: '外部改名一' });
  await expect(title(page)).toHaveText('外部改名一');
  await expect(banner).toHaveCount(0);

  // b) 本地改名（还在 1 秒防抖里）时外部又改 → 冲突提示 →「重新加载」：丢弃本地改动，磁盘仍是外部版本
  await nameField().fill('本地改名二');
  writeProject(ws, rel, { ...base, name: '外部改名二' });
  await expect(banner).toBeVisible();
  await page.screenshot({ path: join(screens, 'video-2-conflict.png') });
  await banner.getByRole('button', { name: '重新加载' }).click();
  await expect(banner).toHaveCount(0);
  await expect(title(page)).toHaveText('外部改名二');
  await expect(nameField()).toHaveValue('外部改名二');
  await page.waitForTimeout(1500); // 越过自动保存的防抖：确认不会把丢弃的改动写回
  expect(readProject(ws, rel).name).toBe('外部改名二');
  await expect(saveState(page)).toHaveText('已保存');

  // c) 再来一次 →「保留我的修改」：强制写回本地版本
  await nameField().fill('本地改名三');
  writeProject(ws, rel, { ...base, name: '外部改名三' });
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: '保留我的修改' }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => readProject(ws, rel).name, { timeout: 10_000 }).toBe('本地改名三');
  await waitSaved(page);
  await expect(title(page)).toHaveText('本地改名三');

  // d) 之后照常：再改名能自动保存（没有残留的冲突 / 过期 mtime）
  await nameField().fill('本地改名四');
  await expect.poll(() => readProject(ws, rel).name, { timeout: 10_000 }).toBe('本地改名四');
  await expect(banner).toHaveCount(0);
  await app.close();
});

test('检查与撤销：规则问题实时显示并跳转；审片标记与过期；外部修改进撤销栈；撤销 agent 修改；音频用途', async () => {
  const { app, page, ws, root, rel } = await openEditor('video-checks', (ws) => {
    const p = demoProject(ws, makeMedia(ws));
    // 0.2 秒 8 个字：每秒 40 字，来不及读
    p.subtitles.cues.push({ id: 's3', start: 3.5, end: 3.7, text: '一二三四五六七八' });
    writeProject(ws, 'videos/demo.sparkvideo.json', p);
    return 'videos/demo.sparkvideo.json';
  });
  const issues = page.getByTestId('video-issues');
  const issueRow = (text: string) => issues.getByTestId('video-issue').filter({ hasText: text });

  // a) 规则问题实时显示；点一下跳到 3.5 秒并选中那条字幕
  await expect(issueRow('来不及读')).toHaveCount(1);
  expect(await timeline(page).getByTestId('video-issue-marker').count()).toBeGreaterThan(0);
  await issueRow('来不及读').click();
  await expect(inspector(page).getByRole('textbox', { name: '文本' })).toHaveValue('一二三四五六七八');
  expect(await currentTime(page)).toBeCloseTo(3.5, 1);
  // 改短文本：问题随编辑消失
  await inspector(page).getByRole('textbox', { name: '文本' }).fill('好');
  await expect(issueRow('来不及读')).toHaveCount(0);
  await waitSaved(page);

  // b) agent 写审片结果（指纹 = 当前工程）：面板显示结论与意见，时间线多出标记；之后改工程 → 标为过期
  const markersBefore = await timeline(page).getByTestId('video-issue-marker').count();
  const reviewed = readProject(ws, rel);
  const review: ReviewFile = {
    version: 1,
    reviewedAt: new Date().toISOString(),
    fingerprint: projectFingerprint(reviewed),
    brief: '5 秒演示',
    summary: '节奏顺，第二段开头偏暗',
    verdict: 'needs_work',
    strengths: [],
    issues: [
      {
        id: 'r1',
        start: 3,
        end: 4,
        severity: 'high',
        category: 'pacing',
        problem: '第二段进得太突然',
        suggestion: '第一段多留半秒',
        targets: [{ kind: 'video', id: 'v2' }],
      },
    ],
  };
  writeFileSync(join(ws, 'videos/demo.review.json'), JSON.stringify(review));
  await expect(page.getByTestId('video-review')).toContainText('节奏顺，第二段开头偏暗');
  await expect(page.getByTestId('video-review')).toContainText('还需修改');
  await expect(page.getByTestId('video-review-stale')).toHaveCount(0);
  await expect(timeline(page).getByTestId('video-issue-marker')).toHaveCount(markersBefore + 1);
  await issueRow('第二段进得太突然').click();
  await expect(inspector(page).getByText('视频片段', { exact: true })).toBeVisible();
  expect(await currentTime(page)).toBeCloseTo(3, 1);
  await page.screenshot({ path: join(screens, 'video-checks-review.png') });
  await inspector(page).getByRole('textbox', { name: '工程名' }).fill('审片后改名');
  await expect(page.getByTestId('video-review-stale')).toBeVisible();
  await waitSaved(page);

  // c) 外部修改（agent 改了 JSON）进撤销栈：⌘Z 退回改之前并落盘
  writeProject(ws, rel, { ...readProject(ws, rel), name: 'agent 改名' });
  await expect(title(page)).toHaveText('agent 改名');
  await page.getByTestId('video-canvas').click();
  await page.keyboard.press('Meta+z');
  await expect(title(page)).toHaveText('审片后改名');
  await expect.poll(() => readProject(ws, rel).name, { timeout: 10_000 }).toBe('审片后改名');
  await waitSaved(page);

  // d) 撤销 agent 修改：agent 写工程前存的快照（这里直接放一份），按钮恢复它并消耗掉
  const db = new DatabaseSync(join(root, 'user-data', 'spark.db'), { readOnly: true });
  const conversationId = String(db.prepare('SELECT id FROM conversation').get()?.id);
  db.close();
  const snapDir = join(root, 'user-data', 'video-snapshots', encodeURIComponent(conversationId), encodeURIComponent(rel));
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, `${Date.now()}-000.json`), JSON.stringify({ ...readProject(ws, rel), name: 'agent 改之前' }));
  // agent 随后改了工程（文件变化让剪辑器重查快照）
  writeProject(ws, rel, { ...readProject(ws, rel), name: 'agent 第二轮' });
  await expect(title(page)).toHaveText('agent 第二轮');
  const agentUndo = page.getByTestId('video-agent-undo');
  await expect(agentUndo).toBeVisible();
  await agentUndo.click();
  await expect(title(page)).toHaveText('agent 改之前');
  await expect.poll(() => readProject(ws, rel).name, { timeout: 10_000 }).toBe('agent 改之前');
  await expect(agentUndo).toHaveCount(0);
  expect(readdirSync(snapDir)).toEqual([]);

  // e) 音频用途：背景音乐改成配音，落盘 role=voice
  await clipBlock(page, 'music.m4a').click();
  await inspector(page).getByRole('combobox', { name: '用途' }).click();
  await page.getByRole('option', { name: '配音 / 人声' }).click();
  await expect.poll(() => readProject(ws, rel).audio[0].role, { timeout: 10_000 }).toBe('voice');
  await app.close();
});

test('转场：接缝里选转场落盘、成片变短；预览转场中途的画面与导出同一帧逐点一致（内置 + 自创表达式）', async () => {
  test.setTimeout(240_000);
  const W = 320;
  const H = 240;
  const rel = 'videos/transition.sparkvideo.json';
  const base = (): VideoProject => ({
    version: 1,
    name: '转场',
    canvas: { width: W, height: H, fps: 30 },
    video: [
      { id: 'v1', type: 'video', src: 'media/red.mp4', sourceDuration: 2, inPoint: 0, outPoint: 2, volume: 1, width: W, height: H },
      { id: 'v2', type: 'video', src: 'media/blue.mp4', sourceDuration: 2, inPoint: 0, outPoint: 2, volume: 1, width: W, height: H },
    ],
    overlays: [],
    audio: [],
    subtitles: { style: 'bottom-outline', cues: [] },
  });
  const { app, page, ws } = await openEditor('video-transition', (ws) => {
    makeSolidVideo(join(ws, 'media/red.mp4'), 2, `${W}x${H}`, 'red');
    makeSolidVideo(join(ws, 'media/blue.mp4'), 2, `${W}x${H}`, 'blue');
    writeProject(ws, rel, base());
    return rel;
  });

  // a) 点接缝 → 检查器里是 46 种内置转场的选择面板；选「圆形展开」落盘，成片 4 → 3.5 秒
  const seam = timeline(page).getByTestId('transition-seam');
  await expect(seam).toHaveCount(1);
  await expect(seam).toHaveAttribute('data-has-transition', 'false');
  await seam.click();
  const picker = page.getByTestId('transition-picker');
  await expect(picker.getByTestId('transition-tile')).toHaveCount(46);
  await picker.getByRole('button', { name: '圆形展开', exact: true }).click();
  await expect.poll(() => readProject(ws, rel).video[0].transition, { timeout: 10_000 }).toEqual({ type: 'circleopen', duration: 0.5 });
  await expect(seam).toHaveAttribute('data-has-transition', 'true');
  await expect(page.getByTestId('video-time')).toContainText('0:03.5');
  await waitSaved(page);
  await page.screenshot({ path: join(screens, 'video-transition-picker.png') });

  // b) 预览与导出逐点比对：1.8 秒正好是第 54 帧，两边的进度都是 P = 0.4
  const grid: Array<[number, number]> = [];
  for (let gy = 1; gy <= 5; gy++) for (let gx = 1; gx <= 7; gx++) grid.push([gx / 8, gy / 6]);
  const compare = async (label: string) => {
    await seekExact(page, 1.8);
    await expect(page.getByTestId('video-time')).toContainText('0:01.8 /');
    await page.waitForTimeout(800);
    const preview = await Promise.all(grid.map(([fx, fy]) => glPixel(page, fx, fy)));
    await page.getByTestId('video-canvas').screenshot({ path: join(screens, `video-transition-${label}.png`) });

    await editor(page).getByRole('button', { name: '导出', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const before = exportsOf(ws);
    await dialog.getByRole('button', { name: before.length ? '重新导出' : '开始导出' }).click();
    if (before.length) await dialog.getByRole('button', { name: '开始导出' }).click();
    await expect(dialog.getByText('导出完成')).toBeVisible({ timeout: 60_000 });
    const out = exportsOf(ws).find((f) => !before.includes(f));
    if (!out) throw new Error('没找到新导出的成片');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(durationOf(join(ws, 'exports', out))).toBeCloseTo(3.5, 1);
    const exported = exportedPixels(join(ws, 'exports', out), 1.8, W, H, grid);

    const diffs = preview.map((p, i) => Math.max(...p.map((v, c) => Math.abs(v - (exported[i]?.[c] ?? 0)))));
    console.log(label, JSON.stringify({ preview, exported, diffs }));
    // 确实在转场中途：一批点混进了前一段的红（R > 40），一批点已经是纯蓝的后一段（R < 5）
    expect(preview.filter(([r]) => r > 40).length).toBeGreaterThanOrEqual(3);
    expect(preview.filter(([r]) => r < 5).length).toBeGreaterThanOrEqual(3);
    // 逐点：九成以上的点各通道差 ≤ 40（边界附近有 yuv420p 色度下采样与缩放的误差），平均差 ≤ 20
    expect(diffs.filter((d) => d <= 40).length).toBeGreaterThanOrEqual(Math.ceil(grid.length * 0.9));
    expect(diffs.reduce((a, b) => a + b, 0) / diffs.length).toBeLessThanOrEqual(20);
  };
  await compare('circleopen');

  // c) agent 自创的转场（菱形展开）：同一条表达式，预览翻译成着色器、导出交给 ffmpeg
  const custom = { type: 'custom' as const, duration: 0.5, name: '菱形展开', expr: 'if(lt(abs(X-W/2)/W+abs(Y-H/2)/H,1-P),B,A)' };
  const withCustom = readProject(ws, rel);
  writeProject(ws, rel, { ...withCustom, video: [{ ...withCustom.video[0], transition: custom }, withCustom.video[1]] });
  await expect(picker).toContainText('菱形展开');
  await compare('custom');
  await app.close();
});

test('视频轨预览帧：片段上平铺抽帧画面，放大后格子变多、按时间取到递增的帧，裁剪后跟着变', async () => {
  const { app, page, ws, rel } = await openEditor('video-filmstrip', (ws) => {
    writeProject(ws, 'videos/demo.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/demo.sparkvideo.json';
  });
  const strip = clipBlock(page, 'a.mp4').getByTestId('video-filmstrip');
  await expect(strip).toBeVisible({ timeout: 15_000 });
  const frames = async () =>
    strip.locator('[data-frame]').evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-frame'))));
  const fitFrames = await frames();
  expect(fitFrames.length).toBeGreaterThan(0);
  // 格子从左到右取到的素材帧不回退
  expect(fitFrames).toEqual([...fitFrames].sort((a, b) => a - b));
  // 背景确实是拼图（Blob URL），文件名小标签仍可读
  const bg = await strip.locator('[data-frame]').first().evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(bg).toMatch(/^url\("blob:/);
  await expect(clipBlock(page, 'a.mp4')).toContainText('a.mp4');
  await page.screenshot({ path: join(screens, 'video-filmstrip-fit.png') });

  // 放大：同一段素材铺出更多格子（以视口中心为锚点缩放，可视区里的格子仍按时间递增）
  for (let i = 0; i < 3; i++) await editor(page).getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(async () => (await frames()).length).toBeGreaterThan(fitFrames.length);
  const zoomed = await frames();
  expect(zoomed).toEqual([...zoomed].sort((a, b) => a - b));
  await page.screenshot({ path: join(screens, 'video-filmstrip-zoomed.png') });

  // 改入点到 1.5 秒：第一格从素材 1.5 秒附近的帧开始（每 0.5 秒一帧 → 第 3 帧起）
  await editor(page).getByRole('button', { name: '适应宽度', exact: true }).click();
  await clipBlock(page, 'a.mp4').click();
  await inspector(page).getByRole('spinbutton', { name: '入点（秒）' }).fill('1.5');
  await expect.poll(async () => (await frames())[0] ?? -1).toBeGreaterThanOrEqual(3);
  await expect
    .poll(() => {
      const c = readProject(ws, rel).video[0];
      return c.type === 'video' ? c.inPoint : -1;
    }, { timeout: 10_000 })
    .toBe(1.5);
  await app.close();
});

test('损坏工程：非法 JSON 与 schema 不过都显示报错页并列出问题，不白屏', async () => {
  const { app, page } = await openEditor('video-invalid', (ws) => {
    writeProject(ws, 'videos/broken.sparkvideo.json', '{ "version": 1, "name": ');
    const bad = demoProject(ws, makeMedia(ws), '坏工程');
    const first = bad.video[0];
    if (first.type === 'video') first.outPoint = first.sourceDuration + 5;
    writeProject(ws, 'videos/bad.sparkvideo.json', bad);
    return 'videos/broken.sparkvideo.json';
  });
  // 两个坏工程先后打开，各占一个标签：只看当前可见的报错页
  const invalid = page.locator('[data-testid="video-invalid"]:visible');
  await expect(invalid).toBeVisible();
  await expect(invalid).toContainText('工程文件有问题，无法在剪辑器里打开');
  await expect(invalid).toContainText('JSON');
  await expect(invalid.getByRole('button', { name: '重试' })).toBeVisible();

  await closeEditor(page);
  await openFromPanel(page, 'videos/bad.sparkvideo.json');
  await expect(sidePanel(page).getByRole('tab')).toHaveCount(2);
  await expect(invalid).toBeVisible();
  await expect(invalid).toContainText('video.0.outPoint: 出点不能超过素材时长');
  await page.screenshot({ path: join(screens, 'video-3-invalid.png') });
  await app.close();
});

test('导出 720p：进度走完，成片时长 / 音轨 / 高度正确；再导一次立即取消，状态已取消且无残留', async () => {
  const { app, page, ws } = await openEditor('video-export', (ws) => {
    // 素材长一些，保证第二次导出在点「取消」时仍在进行
    const media = makeMedia(ws, { a: 10, b: 8, music: 12 });
    const project = demoProject(ws, media, '导出测试');
    const first = project.video[0];
    if (first.type === 'video') {
      first.inPoint = 1;
      first.outPoint = 9;
    }
    project.audio[0].fadeIn = 1;
    project.audio[0].fadeOut = 1;
    writeProject(ws, 'videos/export.sparkvideo.json', project);
    return 'videos/export.sparkvideo.json';
  });
  const total = 8 + durationOf(join(ws, 'media/b.mp4'));

  await editor(page).getByRole('button', { name: '导出', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: '720p' }).click();
  await dialog.getByRole('button', { name: '开始导出' }).click();
  await expect(dialog.getByTestId('video-export-progress')).toBeVisible();
  await expect(dialog.getByText('导出完成')).toBeVisible({ timeout: 120_000 });
  await page.screenshot({ path: join(screens, 'video-4-export-done.png') });

  const outputs = exportsOf(ws);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toMatch(/^导出测试-\d{8}-\d{6}\.mp4$/);
  await expect(dialog).toContainText(`exports/${outputs[0]}`);
  const info = ffprobe(join(ws, 'exports', outputs[0]));
  expect(Math.abs(Number(info.format.duration) - total)).toBeLessThanOrEqual(0.3);
  expect(info.streams.some((s) => s.codec_type === 'audio')).toBe(true);
  expect(info.streams.find((s) => s.codec_type === 'video')?.height).toBe(720);

  // 再导一次，立刻取消
  await dialog.getByRole('button', { name: '重新导出' }).click();
  await dialog.getByRole('radio', { name: '720p' }).click();
  await dialog.getByRole('button', { name: '开始导出' }).click();
  await dialog.getByRole('button', { name: '取消导出' }).click();
  await expect(dialog.getByText('已取消导出')).toBeVisible({ timeout: 20_000 });
  // 取消后半成品被删掉：exports/ 里仍只有第一次的成片
  await expect.poll(() => exportsOf(ws), { timeout: 5_000 }).toEqual(outputs);
  await page.waitForTimeout(500);
  expect(exportsOf(ws)).toEqual(outputs);
  await app.close();
});

test('时间线编辑：缩放 / 拖边裁剪 / 拖动吸附 / 拖拽换位与撤销 / 分割 / 复制 / 删除，每步落盘', async () => {
  const { app, page, ws, rel } = await openEditor('video-timeline', (ws) => {
    writeProject(ws, 'videos/tl.sparkvideo.json', demoProject(ws, makeMedia(ws)));
    return 'videos/tl.sparkvideo.json';
  });
  await expect(saveState(page)).toHaveText('已保存');
  const ids = () => readProject(ws, rel).video.map((c) => c.id);
  const da = durationOf(join(ws, 'media/a.mp4'));

  // 缩放：放大一档 ×1.5；⌘ + 滚轮继续放大，内容可横向滚动；「适应宽度」回到初始
  const fit = await timelinePps(page);
  await editor(page).getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(() => timelinePps(page)).toBeCloseTo(fit * 1.5, 3);
  const scroller = page.getByTestId('video-timeline-scroll');
  await scroller.hover();
  await page.keyboard.down('Meta');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Meta');
  await expect.poll(() => timelinePps(page)).toBeGreaterThan(fit * 1.6);
  expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await editor(page).getByRole('button', { name: '适应宽度', exact: true }).click();
  await expect.poll(() => timelinePps(page)).toBeCloseTo(fit, 3);
  expect(await scroller.evaluate((el) => el.scrollLeft)).toBe(0);
  const pps = await timelinePps(page);

  // 拖 a.mp4 右边往左 1 秒（按住 Alt 不吸附）：出点 = 时长 - 1，后面的 b 顺延
  await dragBy(page, clipBlock(page, 'a.mp4').getByTestId('clip-handle-end'), -pps, { alt: true });
  await expect
    .poll(() => {
      const c = readProject(ws, rel).video[0];
      return c.type === 'video' ? c.outPoint : -1;
    }, { timeout: 10_000 })
    .toBeCloseTo(da - 1, 1);
  await waitSaved(page);
  const aEnd = (() => {
    const c = readProject(ws, rel).video[0];
    return c.type === 'video' ? c.outPoint - c.inPoint : 0;
  })();

  // 拖背景音乐本体到 a 结束处附近（差 4px）：吸附到 a 的结束点，拖动中显示吸附辅助线
  await dragBy(page, clipBlock(page, 'music.m4a'), aEnd * pps + 4, {
    beforeUp: () => expect(page.getByTestId('video-snap-guide')).toBeVisible(),
  });
  await expect.poll(() => readProject(ws, rel).audio[0].start, { timeout: 10_000 }).toBe(aEnd);
  await waitSaved(page);

  // 拖 b.mp4 到 a 前面：换位落盘；⌘Z 撤销这一次拖拽
  await dragBy(page, clipBlock(page, 'b.mp4'), -(aEnd + 0.5) * pps);
  await expect.poll(ids, { timeout: 10_000 }).toEqual(['v2', 'v1']);
  await waitSaved(page);
  await page.keyboard.press('Meta+z');
  await expect.poll(ids, { timeout: 10_000 }).toEqual(['v1', 'v2']);
  await waitSaved(page);
  await page.screenshot({ path: join(screens, 'video-8-timeline.png') });

  // 播放头移到 1 秒，选中 a.mp4，按 S 分割：两半入出点在 1 秒相接，后半段被选中
  await seekTimeline(page, 1);
  await clipBlock(page, 'a.mp4').first().click();
  await page.keyboard.press('s');
  await expect
    .poll(() => readProject(ws, rel).video.map((c) => (c.type === 'video' ? [c.id === 'v2' ? 'v2' : 'a', c.inPoint, c.outPoint] : [])), { timeout: 10_000 })
    .toEqual([['a', 0, 1], ['a', 1, aEnd], ['v2', 0, durationOf(join(ws, 'media/b.mp4'))]]);
  await waitSaved(page);
  await expect(timeline(page).getByRole('button', { name: 'a.mp4', exact: true })).toHaveCount(2);

  // ⌘D 复制选中（后半段）→ 4 段；Delete 删掉副本 → 3 段；工程始终可解析（readProject 内校验）
  await page.keyboard.press('Meta+d');
  await expect.poll(() => readProject(ws, rel).video.length, { timeout: 10_000 }).toBe(4);
  await waitSaved(page);
  await page.keyboard.press('Delete');
  await expect.poll(() => readProject(ws, rel).video.length, { timeout: 10_000 }).toBe(3);
  await waitSaved(page);
  await expect(timeline(page).getByRole('button', { name: 'a.mp4', exact: true })).toHaveCount(2);
  await app.close();
});

test('字幕导出与预览一致：长中英混排字幕自动换行，三种样式下成片帧与预览逐行比对', async () => {
  test.setTimeout(240_000);
  const W = 640;
  const H = 360;
  const text = (style: string) =>
    `【${style}】这是一条很长的字幕，用来检查导出成片时会不会自动换行，并且和预览里看到的行数、位置保持一致。Mixed English words should wrap the same way too.`;
  const projectFor = (style: VideoProject['subtitles']['style']): VideoProject => ({
    version: 1,
    name: '字幕一致性',
    canvas: { width: W, height: H, fps: 30 },
    video: [
      { id: 'v1', type: 'video', src: 'media/solid.mp4', sourceDuration: 3, inPoint: 0, outPoint: 3, volume: 1, width: W, height: H },
    ],
    overlays: [],
    audio: [],
    subtitles: { style, cues: [{ id: 's1', start: 0, end: 3, text: text(style) }] },
  });
  const rel = 'videos/subtitle.sparkvideo.json';
  const { app, page, ws, root } = await openEditor('video-subtitle-match', (ws) => {
    makeSolidVideo(join(ws, 'media/solid.mp4'), 3, `${W}x${H}`);
    writeProject(ws, rel, projectFor('bottom-outline'));
    return rel;
  });

  for (const style of ['bottom-outline', 'bottom-box', 'top'] as const) {
    if (style !== 'bottom-outline') writeProject(ws, rel, projectFor(style)); // 无本地改动 → 剪辑器自动重载
    const subtitle = page.getByTestId('video-subtitle');
    await seekTimeline(page, 1.5);
    await expect(subtitle).toContainText(`【${style}】`, { timeout: 10_000 });
    await page.waitForTimeout(300);
    const shot = join(root, `preview-${style}.png`);
    await page.getByTestId('video-canvas').screenshot({ path: shot });
    const preview = textBands(grayPixels(shot, W, H), W, H);

    await editor(page).getByRole('button', { name: '导出', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const before = exportsOf(ws);
    await dialog.getByRole('button', { name: before.length ? '重新导出' : '开始导出' }).click();
    if (before.length) await dialog.getByRole('button', { name: '开始导出' }).click();
    await expect(dialog.getByText('导出完成')).toBeVisible({ timeout: 60_000 });
    const out = exportsOf(ws).find((f) => !before.includes(f));
    if (!out) throw new Error('没找到新导出的成片');
    const exported = textBands(grayPixels(join(ws, 'exports', out), W, H, 1.5), W, H);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    console.log(style, JSON.stringify({ preview, exported }));
    // 长字幕确实折成多行，且没有冲出画面（左右都留在边距里）
    expect(preview.length).toBeGreaterThanOrEqual(2);
    expect(String(preview.length)).toBe(await subtitle.getAttribute('data-lines'));
    expect(exported).toHaveLength(preview.length);
    for (const [i, e] of exported.entries()) {
      const p = preview[i];
      expect(e.left).toBeGreaterThan(W * 0.03);
      expect(e.right).toBeLessThan(W * 0.97);
      // 每行上下边界差 ≤ 画布高 1%，左右边界差 ≤ 画布宽 2%（实测都在 3px 内）
      expect(Math.abs(e.top - p.top)).toBeLessThanOrEqual(H * 0.01);
      expect(Math.abs(e.bottom - p.bottom)).toBeLessThanOrEqual(H * 0.01);
      expect(Math.abs(e.left - p.left)).toBeLessThanOrEqual(W * 0.02);
      expect(Math.abs(e.right - p.right)).toBeLessThanOrEqual(W * 0.02);
    }
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', '1.5', '-i', join(ws, 'exports', out), '-frames:v', '1', join(screens, `video-9-export-${style}.png`)]);
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-i', shot, '-vf', `scale=${W}:${H}`, join(screens, `video-9-preview-${style}.png`)]);
  }
  await app.close();
});

/** 按住目标中心拖 (dx, dy) 像素（分步移动，触发拖拽阈值） */
async function dragByXY(page: Page, target: Locator, dx: number, dy: number): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error('拖拽目标不可见');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 5 });
  await page.mouse.move(x + dx, y + dy, { steps: 5 });
  await page.mouse.up();
}

test('多轨：旧工程里重叠的音频分成两行；上下拖换轨；添加叠加片段，预览与导出都盖在主轨上；主轨片段拖上去再拖回来', async () => {
  test.setTimeout(240_000);
  const W = 320;
  const H = 240;
  // 行距：视频行 48 + 间隔 4；音频行 32 + 间隔 4
  const VIDEO_PITCH = 52;
  const AUDIO_PITCH = 36;
  const dirs = tempDirs('video-multitrack');
  const ws = dirs.workspace;
  mkdirSync(ws, { recursive: true });
  makeSolidVideo(join(ws, 'media/red.mp4'), 4, `${W}x${H}`, 'red');
  makeSolidVideo(join(ws, 'media/green.mp4'), 2, `${W}x${H}`, 'lime');
  makeAudio(join(ws, 'media/music.m4a'), 5);
  makeAudio(join(ws, 'media/vo.m4a'), 3);
  // 要导入成叠加片段的文件放在工作区外（导入时复制进 media/imports/）
  const overSrc = join(dirs.root, 'over.mp4');
  makeSolidVideo(overSrc, 2, `${W}x${H}`, 'blue');
  const dRed = durationOf(join(ws, 'media/red.mp4'));
  const dGreen = durationOf(join(ws, 'media/green.mp4'));
  const dMusic = durationOf(join(ws, 'media/music.m4a'));
  const dVo = durationOf(join(ws, 'media/vo.m4a'));
  const rel = 'videos/multi.sparkvideo.json';
  // 旧格式：没有 overlays，音频没有 track；两段音频时间重叠（music [0, 5)、vo [1, 4)）
  writeProject(
    ws,
    rel,
    JSON.stringify({
      version: 1,
      name: '多轨',
      canvas: { width: W, height: H, fps: 30 },
      video: [
        { id: 'v1', type: 'video', src: 'media/red.mp4', sourceDuration: dRed, inPoint: 0, outPoint: dRed, volume: 1, width: W, height: H },
        { id: 'v2', type: 'video', src: 'media/green.mp4', sourceDuration: dGreen, inPoint: 0, outPoint: dGreen, volume: 1, width: W, height: H },
      ],
      audio: [
        { id: 'a1', src: 'media/music.m4a', role: 'music', sourceDuration: dMusic, start: 0, inPoint: 0, outPoint: dMusic, volume: 0.5, fadeIn: 0, fadeOut: 0 },
        { id: 'a2', src: 'media/vo.m4a', role: 'voice', sourceDuration: dVo, start: 1, inPoint: 0, outPoint: dVo, volume: 1, fadeIn: 0, fadeOut: 0 },
      ],
      subtitles: { style: 'bottom-outline', cues: [] },
    }),
  );
  const { app, page } = await launch(dirs);
  await newChat(page);
  await openFromPanel(page, rel);
  await expect(saveState(page)).toHaveText('已保存');

  const rows = (kind: string) => timeline(page).locator(`[data-track-kind="${kind}"]`);
  const row = (kind: string, track: number) => timeline(page).locator(`[data-track-kind="${kind}"][data-track="${track}"]`);
  const audioTracks = () => Object.fromEntries(readProject(ws, rel).audio.map((a) => [a.id, a.track]));

  // 1) 重叠的两段音频各占一行，下面多留一条空轨；行标题带序号；还没有叠加轨
  await expect(rows('audio')).toHaveCount(3);
  await expect(row('audio', 0).getByRole('button', { name: 'music.m4a', exact: true })).toBeVisible();
  await expect(row('audio', 1).getByRole('button', { name: 'vo.m4a', exact: true })).toBeVisible();
  await expect(row('audio', 2).getByRole('button')).toHaveCount(0);
  await expect(timeline(page).getByText('音频 2', { exact: true })).toBeVisible();
  await expect(rows('overlay')).toHaveCount(0);
  // 两个片段块不再叠在一起：上下错开一个行距
  const musicBox = await clipBlock(page, 'music.m4a').boundingBox();
  const voBox = await clipBlock(page, 'vo.m4a').boundingBox();
  expect((voBox?.y ?? 0) - (musicBox?.y ?? 0)).toBe(AUDIO_PITCH);
  await page.screenshot({ path: join(screens, 'video-13-multitrack-audio.png') });

  // 2) vo 原地往上拖一行：那里被 music 占着 → 留在自己的轨；拖到 music 后面再上移 → 并到第一条轨，空轨收掉；⌘Z 回到两条轨
  const pps = await timelinePps(page);
  await dragByXY(page, clipBlock(page, 'vo.m4a'), 0, -AUDIO_PITCH);
  await expect(row('audio', 1).getByRole('button', { name: 'vo.m4a', exact: true })).toBeVisible();
  await dragByXY(page, clipBlock(page, 'vo.m4a'), (dMusic - 1 + 0.3) * pps, -AUDIO_PITCH);
  await expect.poll(audioTracks, { timeout: 10_000 }).toEqual({ a1: 0, a2: 0 });
  await waitSaved(page);
  expect(readProject(ws, rel).audio[1].start).toBeGreaterThanOrEqual(dMusic - 0.01);
  await expect(rows('audio')).toHaveCount(2);
  await page.keyboard.press('Meta+z');
  await expect.poll(audioTracks, { timeout: 10_000 }).toEqual({ a1: 0, a2: 1 });
  await waitSaved(page);
  await expect(rows('audio')).toHaveCount(3);

  // 3) 播放头放到 1 秒，「添加叠加片段」：出现叠加轨（上面多留一条空轨），片段起点在播放头
  await seekTimeline(page, 1);
  await stubOpenDialog(app, [overSrc]);
  await editor(page).getByRole('button', { name: '添加叠加片段' }).click();
  await expect.poll(() => readProject(ws, rel).overlays.length, { timeout: 15_000 }).toBe(1);
  await waitSaved(page);
  const overlay = readProject(ws, rel).overlays[0];
  expect(overlay).toMatchObject({ type: 'video', src: 'media/imports/over.mp4', track: 0 });
  expect(overlay.start).toBeCloseTo(1, 1);
  await expect(rows('overlay')).toHaveCount(2);
  await expect(row('overlay', 0).getByRole('button', { name: 'over.mp4', exact: true })).toBeVisible();
  await expect(timeline(page).getByText('叠加 1', { exact: true })).toBeVisible();
  // 选中后检查器显示叠加片段的字段
  await clipBlock(page, 'over.mp4').click();
  await expect(inspector(page).getByText('叠加视频', { exact: true })).toBeVisible();
  await expect(inspector(page).getByLabel('起点（秒）')).toBeVisible();

  // 4) 预览：叠加片段只在自己的时间段里显示，并对齐到素材内时间
  const layer = page.getByTestId('video-overlay');
  await expect(layer).toHaveCount(1);
  const visible = () => layer.evaluate((el) => getComputedStyle(el).visibility);
  const near = (rgb: number[], want: 'red' | 'blue') => {
    const [r, g, b] = rgb;
    return want === 'red' ? r > 180 && g < 80 && b < 80 : b > 180 && r < 80 && g < 80;
  };
  /** 叠加视频当前帧中心的 RGB（画到 2D 画布上读） */
  const layerPixel = () =>
    layer.evaluate((el) => {
      if (!(el instanceof HTMLVideoElement) || el.videoWidth === 0) return [0, 0, 0];
      const c = document.createElement('canvas');
      c.width = el.videoWidth;
      c.height = el.videoHeight;
      const ctx = c.getContext('2d');
      if (!ctx) return [0, 0, 0];
      ctx.drawImage(el, 0, 0);
      return [...ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data.slice(0, 3)];
    });
  await seekExact(page, 0.5);
  await expect.poll(visible).toBe('hidden');
  // 没轮到叠加片段：看到的是主轨（合成画布上是红的）
  await expect.poll(async () => near(await glPixel(page, 0.5, 0.5), 'red')).toBe(true);
  await seekExact(page, overlay.start + 1);
  await expect.poll(visible).toBe('visible');
  await expect.poll(() => layer.evaluate((el) => (el instanceof HTMLVideoElement ? el.currentTime : -1))).toBeCloseTo(1, 1);
  // 叠加片段的画面是蓝的，铺满预览画布并排在合成画布之后（盖在主轨上面）
  await expect.poll(async () => near(await layerPixel(), 'blue')).toBe(true);
  const canvasBox = await page.getByTestId('video-canvas').boundingBox();
  const layerBox = await layer.boundingBox();
  expect(layerBox).toEqual(canvasBox);
  expect(await layer.evaluate((el) => !!(el.compareDocumentPosition(document.querySelector('[data-testid="video-gl"]') ?? el) & Node.DOCUMENT_POSITION_PRECEDING))).toBe(true);
  await page.screenshot({ path: join(screens, 'video-14-multitrack-overlay.png') });
  await seekExact(page, overlay.start + 2.5);
  await expect.poll(visible).toBe('hidden');
  await expect.poll(async () => near(await glPixel(page, 0.5, 0.5), 'red')).toBe(true);
  await page.screenshot({ path: join(screens, 'video-15-multitrack-after-overlay.png') });

  // 5) 主轨的 green 往上拖一行：变成叠加片段，主轨只剩 red、成片变短；再拖回主轨那一行：回到主轨末尾
  await dragByXY(page, clipBlock(page, 'green.mp4'), 0, -VIDEO_PITCH);
  await expect.poll(() => readProject(ws, rel).video.map((c) => c.id), { timeout: 10_000 }).toEqual(['v1']);
  await waitSaved(page);
  expect(readProject(ws, rel).overlays.map((c) => [c.id, c.track])).toEqual([[overlay.id, 0], ['v2', 0]]);
  await expect(row('overlay', 0).getByRole('button', { name: 'green.mp4', exact: true })).toBeVisible();
  await expect(inspector(page).getByText('叠加视频', { exact: true })).toBeVisible();
  await dragByXY(page, clipBlock(page, 'green.mp4'), 0, VIDEO_PITCH);
  await expect.poll(() => readProject(ws, rel).video.map((c) => c.id), { timeout: 10_000 }).toEqual(['v1', 'v2']);
  await waitSaved(page);
  expect(readProject(ws, rel).overlays.map((c) => c.id)).toEqual([overlay.id]);
  await expect(row('video', 0).getByRole('button', { name: 'green.mp4', exact: true })).toBeVisible();

  // 6) 导出：成片仍是主轨的时长；叠加片段的时间段里是它的画面（蓝），前后是主轨（红 / 绿）
  await editor(page).getByRole('button', { name: '导出', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '开始导出' }).click();
  await expect(dialog.getByText('导出完成')).toBeVisible({ timeout: 120_000 });
  const outputs = exportsOf(ws);
  expect(outputs).toHaveLength(1);
  const out = join(ws, 'exports', outputs[0]);
  const info = ffprobe(out);
  expect(Math.abs(Number(info.format.duration) - (dRed + dGreen))).toBeLessThanOrEqual(0.3);
  const outH = info.streams.find((s) => s.codec_type === 'video')?.height ?? H;
  const outW = Math.round((outH * W) / H);
  const center: Array<[number, number]> = [[0.5, 0.5]];
  const at = (t: number) => exportedPixels(out, t, outW, outH, center)[0];
  const isRed = ([r, g, b]: number[]) => r > 180 && g < 80 && b < 80;
  const isBlue = ([r, g, b]: number[]) => b > 180 && r < 80 && g < 80;
  const isGreen = ([r, g, b]: number[]) => g > 180 && r < 80 && b < 80;
  expect(isRed(at(0.5))).toBe(true);
  expect(isBlue(at(overlay.start + 1))).toBe(true);
  expect(isRed(at(overlay.start + 2.5))).toBe(true);
  expect(isGreen(at(dRed + 1))).toBe(true);
  await app.close();
});
