/**
 * 运行中的会话切走再切回来，界面要一直显示「运行中」（本机假的 Responses API 服务，回复可延迟，总是跑）：
 * 模型一次调用可能几分钟没有任何输出，这段时间用户会去看别的会话。回来时输入区必须仍是运行态（有「停止」、
 * 输入框是「补充说明」），不能看起来像空闲——否则用户以为卡死了，还可能当成新消息再发一遍。
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page, test } from '@playwright/test';
import { addConnection, closeConnectionSheet, closeSettings, enableModel, launch, newChat, sendAndWait, setDefaultModel, tempDirs } from './helpers';

const MODEL = 'gpt-slow-test';

interface FakeState {
  /** 开口前等多久 */
  delayMs: number;
  reply: string;
  /** 下一次请求不回文字，而是调用 write_file（要用户审批）；用过一次自动清掉 */
  writeFileNext: boolean;
}

/** 假的 OpenAI：流式回复一句话（或一次 write_file 调用），开口前先等 state.delayMs */
function startSlowOpenAI(state: FakeState): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL, object: 'model' }] }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/responses') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      const reply = state.reply;
      const callTool = state.writeFileNext;
      state.writeFileNext = false;
      const delayMs = state.delayMs;
      const args = JSON.stringify({ file_path: 'slow.txt', content: 'slow' });
      const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write_file', arguments: args, status: 'completed' };
      const message = {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: reply, annotations: [] }],
      };
      const response = {
        id: 'resp_1',
        object: 'response',
        created_at: 1,
        status: 'completed',
        model: MODEL,
        output: [callTool ? call : message],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let seq = 0;
      const ev = (type: string, data: Record<string, unknown>) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
      ev('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      // 模型迟迟不出声：这段时间没有任何事件
      setTimeout(() => {
        if (callTool) {
          ev('response.output_item.added', { output_index: 0, item: { ...call, arguments: '', status: 'in_progress' } });
          ev('response.function_call_arguments.delta', { output_index: 0, item_id: call.id, delta: args });
          ev('response.function_call_arguments.done', { output_index: 0, item_id: call.id, arguments: args });
          ev('response.output_item.done', { output_index: 0, item: call });
        } else {
          ev('response.output_item.added', { output_index: 0, item: { ...message, content: [] } });
          ev('response.output_text.delta', { output_index: 0, item_id: message.id, content_index: 0, delta: reply });
          ev('response.output_item.done', { output_index: 0, item: message });
        }
        ev('response.completed', { response });
        res.end();
      }, delayMs);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const nav = (page: Page) => page.getByRole('navigation', { name: '会话' });
const open = async (page: Page, title: string) => {
  await nav(page).getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('button', { name: '会话菜单' })).toContainText(title);
};

test('运行中切到别的会话再切回来（来回多次）：一直显示运行中；之后到达的审批照常弹出，批准后照常收尾', async () => {
  test.setTimeout(180_000);
  const state: FakeState = { delayMs: 0, reply: '快的回复', writeFileNext: false };
  const server = await startSlowOpenAI(state);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const { app, page } = await launch(tempDirs('running-state'));
  try {
    const sheet = await addConnection(page, { preset: 'OpenAI', baseUrl, apiKey: 'sk-local-test' });
    await enableModel(sheet, MODEL);
    await closeConnectionSheet(page);
    await setDefaultModel(page, MODEL);
    await closeSettings(page);

    // 另一个会话（用来切走）
    await newChat(page);
    await sendAndWait(page, '别的会话');
    await expect(page.getByTestId('timeline')).toContainText('快的回复');

    // 慢会话：模型 25 秒后才开口，开口就是一次要审批的 write_file
    state.delayMs = 25_000;
    state.reply = '慢的回复';
    state.writeFileNext = true;
    await newChat(page);
    const input = page.getByLabel('消息');
    await input.fill('慢会话');
    await input.press('Enter');
    const stop = page.getByRole('button', { name: '停止' });
    await expect(stop).toBeVisible({ timeout: 20_000 });

    // 来回切两次：每次回来都还是运行态
    for (const round of [1, 2, 3]) {
      await open(page, '别的会话');
      await expect(stop).toBeHidden();
      await open(page, '慢会话');
      await expect(stop, `第 ${round} 次切回来`).toBeVisible({ timeout: 5_000 });
      await expect(input).toHaveAttribute('placeholder', /补充说明/);
    }

    // 模型终于开口：审批面板不用重新打开会话就弹出来；批准后续跑（这次不延迟），回复照常显示
    state.delayMs = 0;
    const panel = page.getByTestId('approval-panel');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    await expect(panel).toContainText('write_file');
    await panel.getByRole('button', { name: '批准', exact: true }).click();
    await expect(page.getByTestId('timeline')).toContainText('慢的回复', { timeout: 60_000 });
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible();
    await expect(stop).toBeHidden();
  } finally {
    await app.close();
    server.close();
  }
});
