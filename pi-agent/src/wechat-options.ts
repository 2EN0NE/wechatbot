/**
 * 微信文字选项（ADR-0020）：纯逻辑，无 IO / 无 pi 运行时依赖。
 *
 * 桥在微信发出一组带编号的选项，用户回一条**整条为纯数字**的消息作答。
 * 这里只做「这次展示的编号 → 动作」的校验，不理解归档、恢复或新建：
 * 调用方给出编号与对应动作，并自行决定未命中时是结束选择（普通选择）
 * 还是重发选项（必选步骤）。编号绑定发列表时的目标，不按收数字时的排序重算。
 */

export type OptionResolution<T> =
  | { kind: "chosen"; value: T }
  | { kind: "cancel" }
  | { kind: "miss" };

export interface WechatOptionEntry<T> {
  number: number;
  value: T;
}

export interface WechatOptionSet<T> {
  /** 本次实际展示的编号（升序无关，按展示顺序）。 */
  readonly numbers: readonly number[];
  resolve(raw: string | undefined): OptionResolution<T>;
}

const PURE_NUMBER = /^\d+$/;

/**
 * @param entries 本次实际展示的编号与动作
 * @param cancelNumbers 视为「取消」的编号（例如归档确认的 `0`）
 */
export function createWechatOptionSet<T>(
  entries: ReadonlyArray<WechatOptionEntry<T>>,
  cancelNumbers: readonly number[] = [],
): WechatOptionSet<T> {
  const byNumber = new Map<number, T>();
  for (const entry of entries) byNumber.set(entry.number, entry.value);
  const cancels = new Set(cancelNumbers);
  return {
    numbers: entries.map((entry) => entry.number),
    resolve(raw) {
      const text = (raw ?? "").trim();
      // 只有整条纯数字才算作答：`1.`、`1 ok`、`+1` 都按普通正文处理。
      if (!PURE_NUMBER.test(text)) return { kind: "miss" };
      const number = Number(text);
      if (cancels.has(number)) return { kind: "cancel" };
      const value = byNumber.get(number);
      if (value === undefined) return { kind: "miss" };
      return { kind: "chosen", value };
    },
  };
}
