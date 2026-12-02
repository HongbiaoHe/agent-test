import { describe, expect, it } from 'vitest';
import { diffList, isListChanged } from './save-mode-diff';

describe('diffList', () => {
  it('新建（没有修改前）：全部算保留，不标增减', () => {
    const d = diffList(null, ['a', 'b']);
    expect(d).toEqual({ kept: ['a', 'b'], added: [], removed: [] });
    expect(isListChanged(d)).toBe(false);
  });

  it('修改：分出保留 / 新增 / 移除，各自保持原顺序', () => {
    const d = diffList(['a', 'b', 'c'], ['c', 'd', 'a']);
    expect(d).toEqual({ kept: ['c', 'a'], added: ['d'], removed: ['b'] });
    expect(isListChanged(d)).toBe(true);
  });

  it('只是顺序变了：不算修改', () => {
    expect(isListChanged(diffList(['a', 'b'], ['b', 'a']))).toBe(false);
  });
});
