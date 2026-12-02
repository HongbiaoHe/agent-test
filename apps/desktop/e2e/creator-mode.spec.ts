/**
 * 创造模式的端到端：
 * - 设置 → 模式：内置卡片只能看提示词（没有编辑 / 删除）；「用 AI 创建」用创造模式开会话；
 *   自建模式卡片的「让 AI 修改」开创造会话并预填一句话；
 * - 会话里：切换器里有创造模式；/ 面板只列它自带的技能；创造模式不记成「最近用的模式」；
 * - 真实模型：创造模式里让 agent 造一个模式 → 自动档位也弹确认卡片（模式的样子）→ 批准后出「用它新建会话」卡片 →
 *   新会话按新模式的提示词工作；再让 agent 改名 → 确认卡片标出修改 → 设置页里名字变了
 *   （需要 SPARK_E2E_GOOGLE_API_KEY）。
 * 「通用 / 自建模式拿不到模式工具」由 run-service.creator.test.ts 用假模型确定性地测。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, type Locator, type Page, test } from '@playwright/test';
import {
  apiKey,
  closeSettings,
  launch,
  openSettings,
  saveGoogleKey,
  screens,
  sendAndWait,
  setPermission,
  tempDirs,
  waitTurn,
} from './helpers';

function cards(page: Page): Locator {
  return page.getByRole('dialog').locator('[data-slot="card"]');
}

function modeCard(page: Page, name: string): Locator {
  return cards(page).filter({ has: page.getByText(name, { exact: true }) });
}

const creatorButton = (page: Page) => page.getByRole('button', { name: '模式：创造模式' });

test('创造模式：设置页的内置卡片与入口；切换器、/ 面板；不记成最近用的模式', async () => {
  const dirs = tempDirs('creator-ui');
  const { app, page } = await launch(dirs);

  // 内置卡片：只能看提示词，没有编辑 / 删除
  await openSettings(page, '模式');
  const creator = page.getByTestId('creator-mode-card');
  await expect(creator.getByText('创造模式', { exact: true })).toBeVisible();
  await expect(creator.getByText('内置', { exact: true })).toBeVisible();
  await expect(creator.getByRole('button', { name: '编辑' })).toHaveCount(0);
  await expect(creator.getByRole('button', { name: '删除' })).toHaveCount(0);
  await creator.getByRole('button', { name: '查看提示词' }).click();
  const preview = page.getByRole('dialog', { name: '最终系统提示' });
  await expect(preview).toContainText('专门帮用户设计并保存定制化的 agent 模式');
  // 平台片段已展开
  await expect(preview).toContainText('## 回复语言');
  await page.screenshot({ path: join(screens, 'creator-1-settings-card.png') });
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  // 手动建一个模式（设置页的手动入口照旧可用）
  await page.getByRole('button', { name: '新建模式' }).click();
  const editor = page.getByRole('dialog', { name: '新建模式' });
  await editor.getByLabel('名称').fill('周报助手');
  await editor.getByLabel('系统提示').fill('你是周报助手。');
  await editor.getByRole('button', { name: '创建' }).click();
  await expect(editor).toBeHidden();
  await expect(modeCard(page, '周报助手')).toBeVisible();

  // 「用 AI 创建」：关设置，用创造模式开一个会话
  await page.getByRole('button', { name: '用 AI 创建' }).click();
  await expect(page.getByRole('navigation', { name: '设置分类' })).toBeHidden();
  await expect(creatorButton(page)).toBeVisible();
  const input = page.getByLabel('消息');
  await expect(input).toHaveValue('');

  // / 面板：只有创造模式自带的 create-skills（/skills 安装命令始终在）
  const palette = (name: string) => page.getByRole('button').filter({ has: page.getByText(name, { exact: true }) });
  await input.fill('/');
  await expect(palette('create-skills')).toBeVisible();
  await expect(palette('skills')).toBeVisible();
  await expect(palette('copywriter')).toHaveCount(0);
  await input.fill('');

  // 切换器：通用 / 创造模式 / 自建模式都在，创造模式是选中项
  await creatorButton(page).click();
  const list = page.getByRole('listbox', { name: '模式' });
  await expect(list.getByRole('option', { name: /^通用/ })).toBeVisible();
  await expect(list.getByRole('option', { name: /^创造模式/ })).toHaveAttribute('aria-selected', 'true');
  await expect(list.getByRole('option', { name: /^周报助手/ })).toBeVisible();
  await page.screenshot({ path: join(screens, 'creator-2-switcher.png') });
  // 切到通用再切回创造模式：切换器里选得到
  await list.getByRole('option', { name: /^通用/ }).click();
  await expect(page.getByRole('button', { name: '模式：通用' })).toBeVisible();
  await page.getByRole('button', { name: '模式：通用' }).click();
  await page.getByRole('option', { name: /^创造模式/ }).click();
  await expect(creatorButton(page)).toBeVisible();

  // 「让 AI 修改」：开创造会话，输入框里预填了那句话（不自动发送）
  await openSettings(page, '模式');
  await modeCard(page, '周报助手').getByRole('button', { name: '让 AI 修改' }).click();
  await expect(page.getByRole('navigation', { name: '设置分类' })).toBeHidden();
  await expect(creatorButton(page)).toBeVisible();
  await expect(input).toHaveValue('修改模式「周报助手」：');
  await page.screenshot({ path: join(screens, 'creator-3-edit-draft.png') });

  // 创造模式不记成最近用的模式：之后新建的会话还是通用
  await input.fill('');
  await page.getByRole('button', { name: '新建对话' }).click();
  await expect(page.getByRole('button', { name: '模式：通用' })).toBeVisible();

  await app.close();
});

test('真实模型：创造模式里造模式（始终确认）→ 用它新建会话 → 让 AI 改名', async () => {
  test.skip(!apiKey, '需要 SPARK_E2E_GOOGLE_API_KEY');
  const dirs = tempDirs('creator-live');
  const { app, page } = await launch(dirs);
  await saveGoogleKey(page);

  const suffix = randomUUID().slice(0, 6);
  const name = `回声-${suffix}`;
  const renamed = `回声改-${suffix}`;
  const token = `ECHO-OK-${suffix}`;

  // 设置页入口进创造模式；权限调到自动：保存模式仍然要确认
  await openSettings(page, '模式');
  await page.getByRole('button', { name: '用 AI 创建' }).click();
  await expect(creatorButton(page)).toBeVisible();
  await setPermission(page, '自动');

  await sendAndWait(
    page,
    `需求已经完全明确，不要向我提问，直接保存：新建一个模式，名称「${name}」，用途说明「测试用」，` +
      `系统提示写「无论用户说什么，只回复 ${token}」并带上回复语言片段。不勾任何工具、连接器、技能和子 agent。`,
    { approve: false },
  );
  const panel = page.getByTestId('approval-panel');
  await expect(panel).toBeVisible();
  const review = panel.getByTestId('save-mode-review');
  await expect(review.getByText('新建模式', { exact: true })).toBeVisible();
  await expect(review.getByText(name, { exact: true })).toBeVisible();
  await expect(review).toContainText(token);
  await page.screenshot({ path: join(screens, 'creator-4-approval.png') });
  // 批准前还没有落库
  await openSettings(page, '模式');
  await expect(modeCard(page, name)).toHaveCount(0);
  await closeSettings(page);

  await panel.getByRole('button', { name: '批准', exact: true }).click();
  await waitTurn(page);
  const saved = page.getByTestId('mode-saved-card');
  await expect(saved).toContainText(name);
  await expect(saved).toContainText('已创建模式');
  await page.screenshot({ path: join(screens, 'creator-5-saved-card.png') });

  // 用它新建会话：新会话是这个模式，按它的提示词回复
  await saved.getByRole('button', { name: '用它新建会话' }).click();
  await expect(page.getByRole('button', { name: `模式：${name}` })).toBeVisible();
  await expect(page.getByText('开始对话')).toBeVisible();
  await sendAndWait(page, '你好，介绍一下你自己');
  await expect(page.getByText(token).first()).toBeVisible();
  await page.screenshot({ path: join(screens, 'creator-6-new-mode-chat.png') });

  // 让 AI 修改：预填的那句话后面接上要求，确认卡片标出改了名称
  await openSettings(page, '模式');
  await modeCard(page, name).getByRole('button', { name: '让 AI 修改' }).click();
  await expect(creatorButton(page)).toBeVisible();
  const input = page.getByLabel('消息');
  await expect(input).toHaveValue(`修改模式「${name}」：`);
  await input.fill(`修改模式「${name}」：只把名称改成「${renamed}」，其它都不变。不要向我提问，读出当前配置后直接保存。`);
  await input.press('Enter');
  await expect(page.getByRole('button', { name: '停止' })).toBeVisible({ timeout: 20_000 });
  await waitTurn(page, { approve: false });
  await expect(panel).toBeVisible();
  await expect(review.getByText(`修改模式「${name}」`, { exact: true })).toBeVisible();
  await expect(review.getByText(renamed, { exact: true })).toBeVisible();
  await expect(review.getByText('已修改', { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: join(screens, 'creator-7-approval-update.png') });
  await panel.getByRole('button', { name: '批准', exact: true }).click();
  await waitTurn(page);
  await expect(page.getByTestId('mode-saved-card').last()).toContainText('已更新模式');

  // 设置页里是同一个模式改了名（没有多出一个）
  await openSettings(page, '模式');
  await expect(modeCard(page, renamed)).toBeVisible();
  await expect(modeCard(page, name)).toHaveCount(0);
  await closeSettings(page);

  await app.close();
});
