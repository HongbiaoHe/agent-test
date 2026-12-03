import { describe, expect, it, vi } from 'vitest';
import { autoOpenKeyOf, canvasAutoOpenKey, createAutoOpenStore, secondsLeft, videoAutoOpenKey } from './auto-open';

const projectResult = JSON.stringify({
  path: 'videos/promo.sparkvideo.json',
  name: 'promo',
  duration: 9.3,
  videoClips: 4,
  audioClips: 1,
  subtitles: 5,
  warnings: [],
});

describe('autoOpenKeyOf', () => {
  it('建剪辑工程成功 → 按工程路径；新建 / 打开画布成功 → 按画布 id', () => {
    expect(autoOpenKeyOf('create_video_project', projectResult)).toBe(videoAutoOpenKey('videos/promo.sparkvideo.json'));
    const canvas = JSON.stringify({ canvasId: 'c1', title: '分镜', opened: true });
    expect(autoOpenKeyOf('create_canvas', canvas)).toBe(canvasAutoOpenKey('c1'));
    expect(autoOpenKeyOf('open_canvas', canvas)).toBe(canvasAutoOpenKey('c1'));
  });

  it('工具失败（出不了卡片）、别的工具：不自动打开', () => {
    expect(autoOpenKeyOf('create_video_project', JSON.stringify({ error: '素材不存在' }))).toBeNull();
    expect(autoOpenKeyOf('create_canvas', '报错文本')).toBeNull();
    expect(autoOpenKeyOf('check_video_project', projectResult)).toBeNull();
    expect(autoOpenKeyOf('list_canvases', JSON.stringify({ canvasId: 'c1', title: null, opened: true }))).toBeNull();
    expect(autoOpenKeyOf(undefined, projectResult)).toBeNull();
  });
});

describe('createAutoOpenStore', () => {
  it('登记、取消都会通知订阅者；取消一个没登记的不通知', () => {
    const store = createAutoOpenStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    expect(store.deadline('video:a')).toBeNull();
    store.schedule('video:a', 5000);
    expect(store.deadline('video:a')).toBe(5000);
    expect(store.deadline('canvas:b')).toBeNull();
    store.clear('canvas:b');
    expect(listener).toHaveBeenCalledTimes(1);
    store.clear('video:a');
    expect(store.deadline('video:a')).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    store.schedule('video:a', 9000);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('同一张卡片再次登记：重新计时', () => {
    const store = createAutoOpenStore();
    store.schedule('canvas:c1', 5000);
    store.schedule('canvas:c1', 8000);
    expect(store.deadline('canvas:c1')).toBe(8000);
  });
});

describe('secondsLeft', () => {
  it('向上取整；最后一秒内（含已到点）显示 1', () => {
    expect(secondsLeft(5000, 0)).toBe(5);
    expect(secondsLeft(5000, 1)).toBe(5);
    expect(secondsLeft(5000, 1000)).toBe(4);
    expect(secondsLeft(5000, 4999)).toBe(1);
    expect(secondsLeft(5000, 6000)).toBe(1);
  });
});
