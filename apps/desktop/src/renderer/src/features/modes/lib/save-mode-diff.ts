/**
 * save_mode 确认卡片上的对比：修改已有模式时标出勾选项的增减。
 * before 为 null = 新建（没有可比的，全部按「保留」显示，不打标记）。
 */
export interface ListDiff {
  /** 修改前后都有（或新建时的全部）：按 after 的顺序 */
  kept: string[];
  added: string[];
  /** 修改后去掉的：按 before 的顺序 */
  removed: string[];
}

export function diffList(before: readonly string[] | null, after: readonly string[]): ListDiff {
  if (!before) return { kept: [...after], added: [], removed: [] };
  return {
    kept: after.filter((x) => before.includes(x)),
    added: after.filter((x) => !before.includes(x)),
    removed: before.filter((x) => !after.includes(x)),
  };
}

export const isListChanged = (d: ListDiff): boolean => d.added.length > 0 || d.removed.length > 0;
