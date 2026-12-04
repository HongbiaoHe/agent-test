import { expect, type Locator, type Page, test } from "@playwright/test";

import type { AigcCatalog, CanvasMessage, CanvasSnapshot } from "@/lib/api";

import { apiOk, loggedInAs, uniqueTag } from "./helpers";
import {
  blockGenerationRequests,
  chatPanel,
  composer,
  createCanvas,
  expectNoGeneration,
  flowEdge,
  flowNode,
  getCanvas,
  getCanvasMessages,
  listCanvases,
  openCanvas,
  resetCanvas,
  waitCanvasReady,
  waitCanvasSettled,
} from "./helpers/canvas";

// 画布：列表（新建 / 改名）、手动搭结构（增删节点与连线、改提示词与模型参数）、
// agent 搭工作流（真实模型）、审批模式切换。
//
// 硬约束：本文件的用例一律不产生任何生成任务。
//  - 不点卡片上的 Generate / Merge / Retry；浏览器里这几个接口被 page.route 直接 abort（见 blockGenerationRequests），
//    万一误触也到不了后端，且用例会失败。
//  - 画布一律以 approvalMode=review 开测：agent 想调 generate_media_node 会先停下等审批，用例一律拒绝。
//  - afterEach 对本条建的每块画布断言：GET /conversations/:canvasId/media 为空、节点 mediaGenerationId / mediaStatus 全为 null。
//
// 画布没有删除功能（后端无 DELETE /canvas/:id，列表页也没有删除入口），清理只能做到：
// 停掉在跑的、审批模式恢复 review、删光节点；画布行留在本测试账号下。见文末 fixme 用例。

loggedInAs("e2e-web-canvas@example.test");

// 宽一点：右侧对话面板（384px）打开时，画布左侧仍有足够的空白放两张节点卡
test.use({ viewport: { width: 1600, height: 1000 } });

/** 本条用例建的画布（afterEach 断言无生成并清理）。 */
let createdCanvases: string[] = [];
/** 被拦下的生成请求（应始终为空）。 */
let blockedGenerations: string[] = [];

test.beforeEach(async ({ page }) => {
  createdCanvases = [];
  blockedGenerations = await blockGenerationRequests(page);
});

test.afterEach(async ({ page }) => {
  for (const id of createdCanvases) {
    await resetCanvas(page, id);
    await expectNoGeneration(page, id);
  }
  expect(blockedGenerations, "generation requests sent from the page").toEqual([]);
});

/** 等快照里出现一个不在 known 里的节点，返回它（右键建节点后用来拿服务端分配的 id）。 */
async function waitNewNode(
  page: Page,
  id: string,
  known: string[],
): Promise<CanvasSnapshot["nodes"][number]> {
  let found: CanvasSnapshot["nodes"][number] | undefined;
  await expect
    .poll(async () => {
      found = (await getCanvas(page, id)).nodes.find((n) => !known.includes(n.id));
      return found?.id ?? null;
    })
    .not.toBeNull();
  if (!found) throw new Error("unreachable: poll resolved without a node");
  return found;
}

/** 在画布空白处 (x, y) 右键 → 「Add node」菜单里选一种类型，返回新节点。 */
async function addNodeAt(
  page: Page,
  id: string,
  x: number,
  y: number,
  typeLabel: "Image" | "Video" | "Audio",
): Promise<CanvasSnapshot["nodes"][number]> {
  const known = (await getCanvas(page, id)).nodes.map((n) => n.id);
  await page.mouse.click(x, y, { button: "right" });
  const menu = page.getByText("Add node", { exact: true }).locator("..");
  await expect(menu).toBeVisible();
  await menu
    .getByRole("button")
    .filter({ has: page.getByText(typeLabel, { exact: true }) })
    .click();
  const node = await waitNewNode(page, id, known);
  await expect(flowNode(page, node.id)).toBeVisible();
  return node;
}

/** 点一下节点卡片：选中它，提示词面板（composer）浮出。 */
async function selectNode(page: Page, nodeId: string): Promise<Locator> {
  await flowNode(page, nodeId).click();
  const panel = composer(page);
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("data-id", nodeId);
  return panel;
}

/** 收起提示词面板（取消选中），等它消失。 */
async function collapseComposer(page: Page): Promise<void> {
  await composer(page).getByRole("button", { name: "Collapse" }).click();
  await expect(composer(page)).toHaveCount(0);
}

async function expectNodeField<K extends keyof CanvasSnapshot["nodes"][number]>(
  page: Page,
  id: string,
  nodeId: string,
  key: K,
): Promise<CanvasSnapshot["nodes"][number][K]> {
  const snap = await getCanvas(page, id);
  const node = snap.nodes.find((n) => n.id === nodeId);
  expect(node, `node ${nodeId}`).toBeDefined();
  if (!node) throw new Error("unreachable");
  return node[key];
}

/** 等元素位置稳定（连续两次取到同一个包围盒），返回它：首个节点落地后的 fitView 会挪动视口。 */
async function stableBox(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  let prev = "";
  await expect
    .poll(
      async () => {
        const cur = JSON.stringify(await locator.boundingBox());
        const same = cur === prev && cur !== "null";
        prev = cur;
        return same;
      },
      { intervals: [300] },
    )
    .toBe(true);
  const box = await locator.boundingBox();
  if (!box) throw new Error("element has no box");
  return box;
}

/** control_request 消息里挂起的工具名（审批 / 提问），给报告用。 */
function approvalTools(messages: CanvasMessage[]): string[] {
  const names: string[] = [];
  for (const m of messages) {
    if (m.type !== "control_request") continue;
    const c = m.content;
    if (typeof c !== "object" || c === null || !("actionRequests" in c)) continue;
    const reqs = c.actionRequests;
    if (!Array.isArray(reqs)) continue;
    for (const r of reqs) {
      if (typeof r === "object" && r !== null && "name" in r && typeof r.name === "string") {
        names.push(r.name);
      }
    }
  }
  return names;
}

test("canvas list: create, rename in the editor and the list, reopen", async ({ page }) => {
  const title = `E2E Board ${uniqueTag()}`;
  const renamed = `E2E Renamed ${uniqueTag()}`;

  await page.goto("/canvas-list");
  await expect(page.getByRole("heading", { name: "Canvases" })).toBeVisible();
  await page.getByRole("button", { name: "New canvas" }).first().click();
  await page.waitForURL(/\/canvas\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/").pop() ?? "";
  expect(id).not.toBe("");
  createdCanvases.push(id);
  await waitCanvasReady(page);

  // 新画布：空、idle、默认审批模式 review
  const fresh = await getCanvas(page, id);
  expect(fresh.status).toBe("idle");
  expect(fresh.approvalMode).toBe("review");
  expect(fresh.nodes).toEqual([]);
  await expect(page.getByText("This canvas is empty")).toBeVisible();

  // 顶栏就地改名
  await page.getByRole("button", { name: fresh.title, exact: true }).click();
  const nameInput = page.getByLabel("Canvas name");
  await nameInput.fill(title);
  await nameInput.press("Enter");
  await expect(page.getByRole("button", { name: title, exact: true })).toBeVisible();
  await expect.poll(async () => (await getCanvas(page, id)).title).toBe(title);

  // 回列表：能看到它（新建的排在最前）
  await page.getByRole("button", { name: "Back to canvases" }).click();
  await page.waitForURL(/\/canvas-list$/);
  const row = page.locator("li").filter({ hasText: title });
  await expect(row).toBeVisible();
  expect((await listCanvases(page)).find((c) => c.id === id)?.title).toBe(title);

  // 列表里再改一次名
  await row.hover();
  await page.getByRole("button", { name: `Rename ${title}`, exact: true }).click();
  const listInput = page.getByLabel("Canvas name");
  await listInput.fill(renamed);
  await listInput.press("Enter");
  const renamedRow = page.locator("li").filter({ hasText: renamed });
  await expect(renamedRow).toBeVisible();
  await expect.poll(async () => (await getCanvas(page, id)).title).toBe(renamed);

  // 点行进入编辑页，顶栏是新名字
  await renamedRow.getByRole("button").first().click();
  await page.waitForURL(new RegExp(`/canvas/${id}$`));
  await waitCanvasReady(page);
  await expect(page.getByRole("button", { name: renamed, exact: true })).toBeVisible();
});

test("switching canvases in place and back keeps structural edits working", async ({ page }) => {
  // 回归：在同一个画布外壳里切到另一块画布、再切回已缓存的那块时，乐观并发的 revision 基线曾被清零，
  // 之后每次结构编辑都带 baseRevision 0 被判冲突（保存失败、节点建不出来）。切换走侧栏的客户端跳转。
  const tag = uniqueTag();
  const titleA = `E2E Switch A ${tag}`;
  const titleB = `E2E Switch B ${tag}`;
  const a = await createCanvas(page, titleA);
  const b = await createCanvas(page, titleB);
  createdCanvases.push(a, b);
  await page.addInitScript(() => {
    localStorage.setItem("canvas.panel.chat.open", "false");
    localStorage.setItem("canvas.panel.list.open", "true");
    localStorage.setItem("canvas.panel.list.pinned", "true");
  });
  await page.goto(`/canvas/${a}`);
  await waitCanvasReady(page);

  // A 上先建一个节点（revision 推进到 1，快照进缓存）
  const first = await addNodeAt(page, a, 900, 500, "Image");

  // 侧栏切到 B、再切回 A（A 的快照命中缓存）
  await page.getByRole("button", { name: titleB, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/canvas/${b}$`));
  await waitCanvasReady(page);
  await page.getByRole("button", { name: titleA, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/canvas/${a}$`));
  await expect(flowNode(page, first.id)).toBeVisible();

  // 切回来后的结构编辑照常落库（不被判冲突）
  const box = await stableBox(flowNode(page, first.id));
  const second = await addNodeAt(page, a, box.x + box.width + 260, box.y + box.height / 2, "Video");
  expect((await getCanvas(page, a)).nodes.map((n) => n.id).sort()).toEqual([first.id, second.id].sort());
});

test("build structure by hand: nodes, prompts, model settings, edge; survives reload", async ({
  page,
}) => {
  const tag = uniqueTag();
  const imagePrompt = `E2E a ginger cat on a windowsill ${tag}`;
  const videoPrompt = `E2E the cat jumps down ${tag}`;
  const id = await createCanvas(page, `E2E Manual ${tag}`);
  createdCanvases.push(id);
  expect((await getCanvas(page, id)).approvalMode).toBe("review");
  await openCanvas(page, id, false);

  // 右键空白处建生图节点；首个节点落地后画布会 fitView 一次，所以第二个的落点按第一张卡的位置算
  const image = await addNodeAt(page, id, 500, 500, "Image");
  expect(image.type).toBe("image_gen");
  const imageCard = flowNode(page, image.id);
  const box = await stableBox(imageCard);
  const video = await addNodeAt(page, id, box.x + box.width + 260, box.y + box.height / 2, "Video");
  expect(video.type).toBe("video_gen");

  // 生图节点：写提示词、换模型（只改设置，不点 Generate）
  let panel = await selectNode(page, image.id);
  await panel.getByLabel("Prompt").fill(imagePrompt);
  await expect.poll(() => expectNodeField(page, id, image.id, "prompt")).toBe(imagePrompt);
  await expect(panel.getByRole("button", { name: "Generate" })).toBeVisible();
  await panel.getByTitle("Model").click();
  await page.getByRole("button", { name: "Seedream 5.0 lite", exact: true }).click();
  await expect.poll(() => expectNodeField(page, id, image.id, "mediaModel")).toBe("seedream-5-lite");
  expect(await expectNodeField(page, id, image.id, "mediaChannel")).toBe("byteplus");
  await expect(panel.getByTitle("Model")).toHaveText("Seedream 5.0 lite");
  await collapseComposer(page);

  // 生视频节点：写提示词、改时长档位
  panel = await selectNode(page, video.id);
  await panel.getByLabel("Prompt").fill(videoPrompt);
  await expect.poll(() => expectNodeField(page, id, video.id, "prompt")).toBe(videoPrompt);
  await panel.getByTitle("Generation settings").click();
  await page.getByRole("radio", { name: "5s", exact: true }).click();
  await expect
    .poll(async () => (await expectNodeField(page, id, video.id, "mediaParams"))?.duration ?? null)
    .toBe("5");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("radio", { name: "5s", exact: true })).toHaveCount(0);
  if ((await composer(page).count()) > 0) await collapseComposer(page);

  // 从生图节点的出口拖到生视频节点的入口
  const from = await imageCard.locator(".react-flow__handle.source").boundingBox();
  const to = await flowNode(page, video.id).locator(".react-flow__handle.target").boundingBox();
  if (!from || !to) throw new Error("handles not found");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, from.y + 40, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await getCanvas(page, id)).edges.length).toBe(1);
  const built = await getCanvas(page, id);
  const edge = built.edges[0];
  expect({ source: edge.source, target: edge.target }).toEqual({
    source: image.id,
    target: video.id,
  });
  await expect(flowEdge(page, edge.id)).toBeVisible();

  // 刷新：节点、连线、提示词、模型设置都还在，且与接口一致
  await page.reload();
  await waitCanvasReady(page);
  const snap = await getCanvas(page, id);
  expect(snap.nodes.map((n) => n.id).sort()).toEqual([image.id, video.id].sort());
  expect(snap.edges.map((e) => e.id)).toEqual([edge.id]);
  await expect(page.locator(".react-flow__node")).toHaveCount(snap.nodes.length);
  await expect(page.locator(".react-flow__edge")).toHaveCount(snap.edges.length);
  for (const n of snap.nodes) await expect(flowNode(page, n.id)).toBeVisible();
  await expect(flowEdge(page, edge.id)).toBeVisible();
  const savedImage = snap.nodes.find((n) => n.id === image.id);
  const savedVideo = snap.nodes.find((n) => n.id === video.id);
  expect(savedImage).toMatchObject({
    type: "image_gen",
    prompt: imagePrompt,
    mediaChannel: "byteplus",
    mediaModel: "seedream-5-lite",
  });
  expect(savedVideo).toMatchObject({ type: "video_gen", prompt: videoPrompt });
  expect(savedVideo?.mediaParams?.duration).toBe("5");

  panel = await selectNode(page, image.id);
  await expect(panel.getByLabel("Prompt")).toHaveValue(imagePrompt);
  await expect(panel.getByTitle("Model")).toHaveText("Seedream 5.0 lite");
  await collapseComposer(page);
  panel = await selectNode(page, video.id);
  await expect(panel.getByLabel("Prompt")).toHaveValue(videoPrompt);
  await expect(panel.getByTitle("Generation settings")).toContainText("5s");
  await collapseComposer(page);

  // 删连线：点选连线后按 Delete
  const edgeEl = flowEdge(page, edge.id);
  await edgeEl.dispatchEvent("click");
  await expect(edgeEl).toHaveClass(/selected/);
  await page.keyboard.press("Delete");
  await expect.poll(async () => (await getCanvas(page, id)).edges.length).toBe(0);
  await expect(page.locator(".react-flow__edge")).toHaveCount(0);

  // 删节点：悬停卡片，用卡片上方浮出的操作组里的 Delete（桌面端提示词面板里没有这组操作）
  const videoCard = flowNode(page, video.id);
  await videoCard.hover();
  await videoCard.getByRole("button", { name: "Delete", exact: true }).click();
  await expect
    .poll(async () => (await getCanvas(page, id)).nodes.map((n) => n.id))
    .toEqual([image.id]);
  await expect(flowNode(page, video.id)).toHaveCount(0);
  await expect(page.locator(".react-flow__node")).toHaveCount(1);

  await expectNoGeneration(page, id);
});

test("audio node by hand: prompt, audio model list, feeds a video node; survives reload", async ({
  page,
}) => {
  const tag = uniqueTag();
  const narration = `E2E the morning city slowly wakes up ${tag}`;
  const id = await createCanvas(page, `E2E Audio ${tag}`);
  createdCanvases.push(id);
  await openCanvas(page, id, false);

  // 右键菜单里有音频生成节点；建出来的是 audio_gen
  const audio = await addNodeAt(page, id, 500, 500, "Audio");
  expect(audio.type).toBe("audio_gen");
  const audioCard = flowNode(page, audio.id);
  const box = await stableBox(audioCard);
  const video = await addNodeAt(page, id, box.x + box.width + 260, box.y + box.height / 2, "Video");

  // 提示词：占位文字说明这里写要念的内容；写完落库
  let panel = await selectNode(page, audio.id);
  await expect(panel.getByLabel("Prompt")).toHaveAttribute("placeholder", /text to speak/i);
  await panel.getByLabel("Prompt").fill(narration);
  await expect.poll(() => expectNodeField(page, id, audio.id, "prompt")).toBe(narration);
  await expect(panel.getByRole("button", { name: "Generate" })).toBeVisible();

  // 模型区列的是音频模型（来自 /aigc/models?type=audio）；选一个，落在节点上
  const catalog = await apiOk<AigcCatalog>(page, "/aigc/models?type=audio");
  expect(catalog.type).toBe("audio");
  const first = catalog.channels[0]?.models[0];
  expect(first, "audio model catalog is empty").toBeDefined();
  if (!first) return;
  await expect(panel.getByTitle("Model")).not.toHaveText("");
  await panel.getByTitle("Model").click();
  // 默认模型的名字同时写在触发按钮上：列表里的那一项排在后面
  await page
    .getByRole("button", { name: first.display_name ?? first.model_alias, exact: true })
    .last()
    .click();
  await expect.poll(() => expectNodeField(page, id, audio.id, "mediaModel")).toBe(first.model_alias);
  await collapseComposer(page);

  // 音频节点的出口连到生视频节点的入口：音频作为视频的参考素材
  const from = await audioCard.locator(".react-flow__handle.source").boundingBox();
  const to = await flowNode(page, video.id).locator(".react-flow__handle.target").boundingBox();
  if (!from || !to) throw new Error("handles not found");
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, from.y + 40, { steps: 8 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await getCanvas(page, id)).edges.length).toBe(1);
  const edge = (await getCanvas(page, id)).edges[0];
  expect({ source: edge.source, target: edge.target }).toEqual({ source: audio.id, target: video.id });

  // 刷新后都还在
  await page.reload();
  await waitCanvasReady(page);
  const snap = await getCanvas(page, id);
  expect(snap.nodes.find((n) => n.id === audio.id)).toMatchObject({
    type: "audio_gen",
    prompt: narration,
    mediaModel: first.model_alias,
  });
  await expect(flowNode(page, audio.id)).toBeVisible();
  await expect(flowEdge(page, edge.id)).toBeVisible();
  panel = await selectNode(page, audio.id);
  await expect(panel.getByLabel("Prompt")).toHaveValue(narration);
});

// 这一条会产生一次「测试模式」生成：不调生成服务、不花额度，产物是本地的占位音频。
// 画布不进 createdCanvases（afterEach 对那里的画布断言「没有任何生成」）；页面本身不发生成请求（经接口触发）。
test("audio node in test mode: placeholder clip is generated and plays on the card", async ({ page }) => {
  const tag = uniqueTag();
  const id = await createCanvas(page, `E2E Audio Mock ${tag}`);
  // 这个环境关了测试模式（CANVAS_MOCK_MEDIA_ENABLED=false）就跳过：真实生成要花额度，不在这里跑
  test.skip(!(await getCanvas(page, id)).mockMediaAvailable, "canvas test mode is disabled in this environment");
  await apiOk(page, `/canvas/${id}`, { method: "PATCH", body: { mockMedia: true } });
  expect((await getCanvas(page, id)).mockMedia).toBe(true);
  await openCanvas(page, id, false);

  const audio = await addNodeAt(page, id, 500, 500, "Audio");
  const panel = await selectNode(page, audio.id);
  await panel.getByLabel("Prompt").fill(`E2E narration ${tag}`);
  await expect.poll(() => expectNodeField(page, id, audio.id, "prompt")).toBe(`E2E narration ${tag}`);
  await collapseComposer(page);

  await apiOk(page, `/canvas/${id}/nodes/${audio.id}/generate`, { method: "POST" });
  await expect
    .poll(() => expectNodeField(page, id, audio.id, "mediaStatus"), { timeout: 90_000 })
    .toBe("done");
  const done = (await getCanvas(page, id)).nodes.find((n) => n.id === audio.id);
  expect(done?.mediaMock).toBe(true);
  expect(done?.outputs).toEqual([{ type: "audio", content: done?.mediaVersionId }]);
  // 卡片上出现播放器，并且真的载入了一段音频
  const player = flowNode(page, audio.id).locator("audio");
  await expect(player).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => player.evaluate((el) => (el instanceof HTMLAudioElement ? el.duration : 0)), { timeout: 30_000 })
    .toBeGreaterThan(1);
  await resetCanvas(page, id);
});

// agent 动作动画：画布被 agent 占用期间，它新建的节点由一枚鼠标拉开；它更新的节点、接上的线，
// 亮起同色光效、鼠标在节点上走几处干活；演完都消失。同时在演的几处颜色互不相同。
// 以「desktop 本机 agent」的身份走 canvas-agent 接口占用画布并操作——不经模型，时序可控；只改结构，不生成。
test("agent activity on the canvas: new nodes are drawn in, updates and new edges get a working cursor", async ({
  page,
}) => {
  const id = await createCanvas(page, `E2E Activity ${uniqueTag()}`);
  createdCanvases.push(id);
  await openCanvas(page, id, false);
  const arrival = page.getByTestId("agent-arrival");
  const working = page.getByTestId("agent-working");
  const edgeGlow = page.getByTestId("agent-edge");
  const arriving = page.locator(".canvas-node--arriving");
  const colorsOf = (fx: Locator) => fx.evaluateAll((els) => els.map((el) => el.getAttribute("data-color")));
  const holderId = `e2e-${uniqueTag()}`;
  const asAgent = (op: Record<string, unknown>) =>
    apiOk<{ patch: { node?: { id: string } } }>(page, `/canvas-agent/${id}/ops`, {
      method: "POST",
      body: { holderId, op },
    });
  const addAsAgent = async (type: string, label: string, x: number): Promise<string> => {
    const { patch } = await asAgent({ op: "add_node", type, label, x, y: 0 });
    if (!patch.node) throw new Error("add_node returned no node");
    return patch.node.id;
  };

  await apiOk(page, `/canvas-agent/${id}/lock`, { method: "POST", body: { holderId, label: "E2E Agent" } });
  try {
    // 占用到了页面上（工作光效出现，对话默认停靠右侧 → 从右侧涌入）再动手
    await expect(page.getByTestId("agent-glow")).toHaveAttribute("data-origin", "right");

    // 1) 新建：三个节点同时入场，各有一枚鼠标 + 方框，颜色互不相同；卡片自己处在「被拉开」的状态
    const [shot, narration, clip] = await Promise.all([
      addAsAgent("image_gen", "Shot", 0),
      addAsAgent("audio_gen", "Narration", 340),
      addAsAgent("video_gen", "Clip", 680),
    ]);
    await expect(arrival).toHaveCount(3);
    await expect(arriving).toHaveCount(3);
    expect(new Set(await colorsOf(arrival)).size).toBe(3);
    // 拉满后鼠标与方框消失，节点留在画布上
    await expect(arrival).toHaveCount(0, { timeout: 5_000 });
    await expect(arriving).toHaveCount(0);
    await expect(page.locator(".react-flow__node")).toHaveCount(3);

    // 2) 更新：两个节点同时被改 → 各亮起一处「干活」（不是拉开），颜色不同；演完消失
    await Promise.all([
      asAgent({ op: "update_node", nodeId: shot, prompt: "an orange cat on a windowsill" }),
      asAgent({ op: "update_node", nodeId: narration, label: "Voice-over" }),
    ]);
    await expect(working).toHaveCount(2);
    await expect(flowNode(page, shot).getByTestId("agent-working")).toHaveCount(1);
    await expect(flowNode(page, narration).getByTestId("agent-working")).toHaveCount(1);
    expect(new Set(await colorsOf(working)).size).toBe(2);
    await expect(arrival).toHaveCount(0);
    await expect(arriving).toHaveCount(0);
    await expect(working).toHaveCount(0, { timeout: 5_000 });

    // 3) 连线：新连线描一遍光，鼠标在目标节点上干活，两者同色；演完消失、连线留着
    await asAgent({ op: "add_edge", source: narration, target: clip });
    await expect(edgeGlow).toHaveCount(1);
    await expect(flowNode(page, clip).getByTestId("agent-working")).toHaveCount(1);
    await expect(working).toHaveCount(1);
    const glowColor = await edgeGlow.evaluate((el) => getComputedStyle(el).stroke);
    const cursorColor = await working.locator("svg").evaluate((el) => getComputedStyle(el).fill);
    expect(glowColor).toBe(cursorColor);
    await expect(edgeGlow).toHaveCount(0, { timeout: 5_000 });
    await expect(working).toHaveCount(0);
    await expect(page.locator(".react-flow__edge")).toHaveCount(1);

    // 4) 挪位置也是 agent 的动作（update_node 带坐标）：同样演一段干活
    await asAgent({ op: "update_node", nodeId: shot, x: 0, y: 220 });
    await expect(flowNode(page, shot).getByTestId("agent-working")).toHaveCount(1);
    await expect(working).toHaveCount(0, { timeout: 5_000 });
  } finally {
    await apiOk(page, `/canvas-agent/${id}/unlock`, { method: "POST", body: { holderId } });
  }

  // 没被占用时用户自己加的节点：直接出现，不演
  await expect(page.getByTestId("agent-glow")).toHaveCount(0);
  const box = await page.locator(".react-flow").boundingBox();
  if (!box) throw new Error("canvas is not laid out");
  const mine = await addNodeAt(page, id, box.x + 120, box.y + 160, "Image");
  await expect(flowNode(page, mine.id).locator(".canvas-node")).not.toHaveClass(/canvas-node--arriving/);
  await expect(arrival).toHaveCount(0);
  await expect(working).toHaveCount(0);
});

// 状态胶囊里的「Auto-focus」开关：agent 操控期间视野要不要跟着它刚建的节点走。默认开，选择记在本机。
// 同样以「desktop 本机 agent」的身份占用画布并加节点，不经模型、不生成。
test("auto-focus switch in the agent status pill: off keeps the view still, on follows new nodes; remembered", async ({
  page,
}) => {
  const id = await createCanvas(page, `E2E Follow ${uniqueTag()}`);
  createdCanvases.push(id);
  await openCanvas(page, id, false);
  const holderId = `e2e-${uniqueTag()}`;
  const lock = () =>
    apiOk(page, `/canvas-agent/${id}/lock`, { method: "POST", body: { holderId, label: "E2E Agent" } });
  const addAsAgent = (label: string, x: number, y: number) =>
    apiOk(page, `/canvas-agent/${id}/ops`, {
      method: "POST",
      body: { holderId, op: { op: "add_node", type: "image_gen", label, x, y } },
    });
  const viewport = () => page.locator(".react-flow__viewport").evaluate((el) => getComputedStyle(el).transform);
  const arrival = page.getByTestId("agent-arrival");
  const follow = page.getByRole("switch", { name: "Auto-focus on agent changes" });

  await lock();
  try {
    // 胶囊出现时开关就在里面，默认开
    await expect(page.getByText("Desktop agent is editing")).toBeVisible();
    await expect(follow).toBeChecked();
    await addAsAgent("First", 0, 0);
    await expect(arrival).toHaveCount(1);
    await expect(arrival).toHaveCount(0, { timeout: 5_000 });

    // 关掉：记在本机，刷新后还是关的
    await follow.click();
    await expect(follow).not.toBeChecked();
    await page.reload();
    await waitCanvasReady(page);
    await lock();
    await expect(follow).not.toBeChecked();

    // 关着的时候 agent 在很远的地方建节点：节点照样入场，视野不动
    await expect(flowNode(page, (await getCanvas(page, id)).nodes[0].id)).toBeVisible();
    const still = await viewport();
    await addAsAgent("Far away", 3000, 2000);
    await expect(arrival).toHaveCount(1);
    await expect(arrival).toHaveCount(0, { timeout: 5_000 });
    expect(await viewport()).toBe(still);

    // 打开：再建一个远处的节点，视野跟过去
    await follow.click();
    await expect(follow).toBeChecked();
    await addAsAgent("Other side", -3000, -2000);
    await expect.poll(viewport, { timeout: 5_000 }).not.toBe(still);
  } finally {
    await apiOk(page, `/canvas-agent/${id}/unlock`, { method: "POST", body: { holderId } });
  }
  // 没有 agent 在操控时胶囊与开关一起消失
  await expect(follow).toHaveCount(0);
});

// 缩放范围 0.2–5 倍：缩放按钮一直点到底，停在上下限
test("canvas zoom is clamped to 0.2x – 5x", async ({ page }) => {
  const id = await createCanvas(page, `E2E Zoom ${uniqueTag()}`);
  createdCanvases.push(id);
  await openCanvas(page, id, false);
  const zoom = () =>
    page.locator(".react-flow__viewport").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  const zoomOut = page.getByRole("button", { name: "Zoom out" });
  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  for (let i = 0; i < 15; i++) await zoomOut.click();
  await expect.poll(zoom).toBeCloseTo(0.2, 3);
  for (let i = 0; i < 25; i++) await zoomIn.click();
  await expect.poll(zoom).toBeCloseTo(5, 3);
});

// 左下角小地图开关：默认收起；点开后小地图浮在开关键正上方（不压住按钮），再点收起
test("minimap toggles from the bottom-left button", async ({ page }) => {
  const id = await createCanvas(page, `E2E Minimap ${uniqueTag()}`);
  createdCanvases.push(id);
  await openCanvas(page, id, false);
  const toggle = page.getByRole("button", { name: "Minimap", exact: true });
  const minimap = page.locator(".react-flow__minimap");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(minimap).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(minimap).toBeVisible();
  const mapBox = await minimap.boundingBox();
  const btnBox = await toggle.boundingBox();
  const flowBox = await page.locator(".react-flow").first().boundingBox();
  if (!mapBox || !btnBox || !flowBox) throw new Error("missing layout boxes");
  // 在画布左下角、按钮上方
  expect(mapBox.y + mapBox.height).toBeLessThanOrEqual(btnBox.y);
  expect(mapBox.x - flowBox.x).toBeLessThan(40);
  expect(flowBox.y + flowBox.height - (btnBox.y + btnBox.height)).toBeLessThan(40);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(minimap).toHaveCount(0);
});

// agent 工作光效从对话所在的一侧涌入：对话停靠左侧 → 从左边，停靠右侧 → 从右边；占用结束后光效退场卸载。
// 以「desktop 本机 agent」的身份占用画布，不经模型、不生成。
test("agent working glow enters from the side the chat panel is docked on, and leaves when the agent stops", async ({
  page,
}) => {
  const id = await createCanvas(page, `E2E Glow ${uniqueTag()}`);
  createdCanvases.push(id);
  const dockChat = (side: "left" | "right") =>
    page.addInitScript((s) => {
      localStorage.setItem("canvas.panel.chat.placement", JSON.stringify({ mode: "dock", side: s, width: 384 }));
    }, side);
  const holderId = `e2e-${uniqueTag()}`;
  const lock = () =>
    apiOk(page, `/canvas-agent/${id}/lock`, { method: "POST", body: { holderId, label: "E2E Agent" } });
  const unlock = () => apiOk(page, `/canvas-agent/${id}/unlock`, { method: "POST", body: { holderId } });
  const glow = page.getByTestId("agent-glow");
  // 光环那一层的四边带宽（组件逐帧写在内联 padding 上）：出现后应收拢到一圈有厚度的光环
  const ringPadding = () =>
    glow.locator(".canvas-agent-glow__ring").nth(1).evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));

  // 光涌入时底下的画布被推开、触发侧往里压（react-flow 根节点上的 transform），约 0.9s 内回弹复原
  const flowTransform = () => page.locator(".react-flow").first().evaluate((el) => getComputedStyle(el).transform);

  await dockChat("left");
  await openCanvas(page, id, true);
  await expect(glow).toHaveCount(0);
  expect(await flowTransform()).toBe("none");
  await lock();
  try {
    await expect.poll(flowTransform, { intervals: [16], timeout: 3_000 }).not.toBe("none");
    await expect.poll(flowTransform, { timeout: 3_000 }).toBe("none");
    await expect(glow).toHaveAttribute("data-origin", "left");
    await expect(glow).toHaveAttribute("data-state", "active");
    // 只有四周的三层光环，没有整屏铺色（从触发侧横扫过来的光团）
    await expect(glow.locator(":scope > div")).toHaveCount(3);
    await expect(glow.locator(":scope > div:not(.canvas-agent-glow__wrap)")).toHaveCount(0);
    // 镜像：左侧触发是整层水平翻转
    await expect(glow).toHaveCSS("transform", "matrix(-1, 0, 0, 1, 0, 0)");
    await expect.poll(ringPadding, { timeout: 5_000 }).toBeGreaterThan(0);
  } finally {
    await unlock();
  }
  // 退场（约 0.22s）后整层卸载
  await expect(glow).toHaveCount(0, { timeout: 5_000 });

  // 对话挪到右侧停靠：光效改从右边涌入
  await dockChat("right");
  await page.reload();
  await waitCanvasReady(page);
  await lock();
  try {
    await expect(glow).toHaveAttribute("data-origin", "right");
    await expect(glow).toHaveCSS("transform", "none");
  } finally {
    await unlock();
  }
  await expect(glow).toHaveCount(0, { timeout: 5_000 });

  // 减弱动态效果：不涌入、不推画布，但光环要照常画出来（一圈静止的彩色光环）
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.reload();
  await waitCanvasReady(page);
  await lock();
  try {
    await expect(glow).toBeVisible();
    const ringBackground = () =>
      glow.locator(".canvas-agent-glow__ring").nth(1).evaluate((el) => getComputedStyle(el).backgroundImage);
    await expect.poll(ringBackground, { timeout: 3_000 }).toContain("conic-gradient");
    await page.waitForTimeout(600);
    expect(await flowTransform()).toBe("none");
  } finally {
    await unlock();
  }
  await expect(glow).toHaveCount(0, { timeout: 5_000 });
});

test("agent builds the workflow in review mode without generating", async ({ page }, testInfo) => {
  test.setTimeout(540_000);
  const tag = `E2EMARK${uniqueTag()}`;
  const id = await createCanvas(page, `E2E Agent ${tag}`);
  createdCanvases.push(id);
  expect((await getCanvas(page, id)).approvalMode).toBe("review");
  await openCanvas(page, id, true);

  const chat = chatPanel(page);
  await expect(chat.getByRole("button", { name: "Approval mode" })).toHaveText("Review");

  const goal =
    "只搭结构，不要触发任何生成：不要调用 generate_media_node 或 merge_video_node，也不需要问我问题。" +
    `1) 建一个生图节点（image_gen），提示词写：一只橘猫坐在窗台上 ${tag}。` +
    "2) 再建一个生视频节点（video_gen），提示词写：橘猫从窗台跳下。" +
    "3) 把生图节点连到生视频节点。做完这三步就结束，不要做别的。";
  const composerInput = chat.getByPlaceholder("Describe the workflow, or type / for skills");
  await composerInput.fill(goal);
  const posted = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith(`/api-backend/canvas/${id}/messages`),
  );
  await composerInput.press("Enter");
  expect((await posted).ok()).toBe(true);
  expect((await getCanvas(page, id)).approvalMode).toBe("review");
  // 跑起来后顶栏的「Agent working」胶囊里带着自动聚焦开关，默认开
  await expect(page.getByRole("switch", { name: "Auto-focus on agent changes" })).toBeChecked({
    timeout: 30_000,
  });

  // 等这一轮结束；中途停下来等审批 / 提问就拒绝（审批）或让它按结构继续（提问）
  const deadline = Date.now() + 480_000;
  let snap = await waitCanvasSettled(page, id, 480_000);
  while (snap.status === "waiting_approval") {
    const ask = chat.getByText(/^(Agent needs approval|Agent asks)$/);
    await expect(ask).toBeVisible();
    if ((await ask.textContent()) === "Agent needs approval") {
      await chat.getByRole("button", { name: /^Cancel( all)?$/ }).click();
    } else {
      await chat.getByLabel("Your answer").fill("按你的判断继续，只搭结构，不要触发任何生成。");
      await chat.getByRole("button", { name: "Send answer" }).click();
    }
    await expect
      .poll(async () => (await getCanvas(page, id)).status, { timeout: 30_000 })
      .not.toBe("waiting_approval");
    snap = await waitCanvasSettled(page, id, Math.max(deadline - Date.now(), 1_000));
  }
  const approvals = approvalTools(await getCanvasMessages(page, id));
  testInfo.annotations.push({
    type: "approvals",
    description: approvals.length ? approvals.join(", ") : "none",
  });
  expect(snap.status).toBe("done");

  // 画布上：带标记串的生图节点 → 生视频节点 的连线
  const images = snap.nodes.filter((n) => n.type === "image_gen" && n.prompt?.includes(tag));
  const videos = snap.nodes.filter((n) => n.type === "video_gen");
  expect(images.length, JSON.stringify(snap.nodes)).toBeGreaterThanOrEqual(1);
  expect(videos.length, JSON.stringify(snap.nodes)).toBeGreaterThanOrEqual(1);
  const link = snap.edges.find(
    (e) => images.some((n) => n.id === e.source) && videos.some((n) => n.id === e.target),
  );
  expect(link, JSON.stringify(snap.edges)).toBeDefined();
  if (!link) throw new Error("unreachable");
  await expect(flowNode(page, link.source)).toBeVisible();
  await expect(flowNode(page, link.target)).toBeVisible();
  // 连线只断言已渲染：两个节点被 agent 放在同一行时连线是条水平线，外框高度为 0，
  // Playwright 会把它判成 hidden（与连线是否真的画出来无关）
  await expect(flowEdge(page, link.id)).toBeAttached();
  expect(snap.approvalMode).toBe("review");

  await expectNoGeneration(page, id);
});

test("approval mode switcher: review ↔ auto is saved with the next message", async ({ page }) => {
  test.setTimeout(180_000);
  const id = await createCanvas(page, `E2E Approval ${uniqueTag()}`);
  createdCanvases.push(id);
  await openCanvas(page, id, true);
  const chat = chatPanel(page);
  const trigger = chat.getByRole("button", { name: "Approval mode" });
  const input = chat.getByPlaceholder("Describe the workflow, or type / for skills");
  await expect(trigger).toHaveText("Review");

  /** 在切换器里选一档；它只改输入框的本地选择，随下一条消息落库。 */
  async function pick(label: "Full autopilot" | "Ask before risky steps", shown: string) {
    await trigger.click();
    await page
      .getByRole("listbox", { name: "Approval mode" })
      .getByRole("option")
      .filter({ hasText: label })
      .click();
    await expect(trigger).toHaveText(shown);
  }

  /** 发一条消息并立刻停掉（worker 开跑前的 gate 会拦下，agent 不做任何事），等画布停稳。 */
  async function sendAndStop(text: string) {
    await input.fill(text);
    const posted = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith(`/api-backend/canvas/${id}/messages`),
    );
    await input.press("Enter");
    expect((await posted).ok()).toBe(true);
    await apiOk(page, `/canvas/${id}/stop`, { method: "POST" });
    const settled = await waitCanvasSettled(page, id);
    expect(settled.status).toBe("stopped");
    await expect(input).toBeEnabled();
  }

  // 切到 auto：只是本地选择，接口里还是 review；发消息时一并落库
  await pick("Full autopilot", "Auto");
  expect((await getCanvas(page, id)).approvalMode).toBe("review");
  await sendAndStop("只回复 OK，不要调用任何工具。");
  expect((await getCanvas(page, id)).approvalMode).toBe("auto");

  // 刷新后切换器按会话值显示 Auto
  await page.reload();
  await waitCanvasReady(page);
  await expect(trigger).toHaveText("Auto");

  // 切回 review，同样随消息落库
  await pick("Ask before risky steps", "Review");
  expect((await getCanvas(page, id)).approvalMode).toBe("auto");
  await sendAndStop("只回复 OK，不要调用任何工具。");
  expect((await getCanvas(page, id)).approvalMode).toBe("review");
  await page.reload();
  await waitCanvasReady(page);
  await expect(trigger).toHaveText("Review");
});

// 画布不能删除：后端 CanvasController 没有 DELETE /canvas/:id，列表页（CanvasGallery）也没有删除入口，
// 只有置顶 / 重命名。功能缺失而非 bug，按期望行为写好、标 fixme 跳过，待产品补上删除后去掉标注。
test.fixme("delete a canvas from the list", async ({ page }) => {
  const title = `E2E Doomed ${uniqueTag()}`;
  const id = await createCanvas(page, title);
  createdCanvases.push(id);
  await page.goto("/canvas-list");
  const row = page.locator("li").filter({ hasText: title });
  await row.hover();
  await page.getByRole("button", { name: `Delete ${title}`, exact: true }).click();
  await expect(row).toHaveCount(0);
  expect((await listCanvases(page)).some((c) => c.id === id)).toBe(false);
});
