import { CANVAS_STATE_MARKER } from '@agent-test/canvas-schema';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { CanvasRunSession } from './canvas-run';
import { type CanvasRunContext, createGetCanvasTool, DESKTOP_CANVAS_PROMPT, GET_CANVAS_TOOL } from './canvas-tools';
import type { CanvasWeb } from './canvas-web';

const STATE = `${CANVAS_STATE_MARKER}\n节点 2 个：n1 image_gen「镜头一」；n2 video_gen「镜头二」\n连线：n1 → n2`;

function context(current: string | null, agentContext: (id: string) => Promise<string>) {
  const fetched = vi.fn(agentContext);
  // 这把工具只用到 web.agentContext 与 current()：其余成员用不到，注入处一次性断言成完整类型
  const ctx: CanvasRunContext = {
    web: { agentContext: fetched } as unknown as CanvasWeb,
    session: {} as unknown as CanvasRunSession,
    conversationId: 'conv-1',
    current: () => current,
    bind: () => undefined,
  };
  return { ctx, fetched };
}

const call = async (ctx: CanvasRunContext) => z.string().parse(await createGetCanvasTool(ctx).invoke({}));

describe('get_canvas', () => {
  it('返回当前画布的状态文本（节点、连线），与自动注入的是同一份', async () => {
    const { ctx, fetched } = context('canvas-1', () => Promise.resolve(STATE));
    expect(await call(ctx)).toBe(STATE);
    expect(fetched).toHaveBeenCalledWith('canvas-1');
  });

  it('对话还没有打开画布：提示先新建或打开，不去请求', async () => {
    const { ctx, fetched } = context(null, () => Promise.resolve(STATE));
    const out = await call(ctx);
    expect(out).toContain('还没有打开画布');
    expect(out).toContain('create_canvas');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('取状态失败：把原因作为结果返回给模型，不抛出', async () => {
    const { ctx } = context('canvas-1', () => Promise.reject(new Error('画布不存在')));
    expect(await call(ctx)).toBe('查看画布失败：画布不存在');
  });

  it('工具名固定为 get_canvas，画布提示段里说明了什么时候用它', () => {
    expect(GET_CANVAS_TOOL).toBe('get_canvas');
    expect(DESKTOP_CANVAS_PROMPT).toContain('`get_canvas`');
  });
});
