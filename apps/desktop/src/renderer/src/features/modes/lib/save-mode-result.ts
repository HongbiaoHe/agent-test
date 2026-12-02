/**
 * save_mode 的工具结果（LangChain 把返回值序列化成 JSON 字符串）→ 对话里的「模式已保存」卡片。
 * 只认成功形态 `{ status:'saved', id, name, created }`；保存失败返回的是说明文字，这里给 null，不出卡片。
 */
import { type SaveModeResult, SaveModeResultSchema } from '../../../../../shared/modes';

export type { SaveModeResult };
export { SAVE_MODE_TOOL } from '../../../../../shared/modes';

export function parseSaveModeResult(content: unknown): SaveModeResult | null {
  let raw: unknown = content;
  if (typeof content === 'string') {
    try {
      raw = JSON.parse(content);
    } catch {
      return null;
    }
  }
  const parsed = SaveModeResultSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
