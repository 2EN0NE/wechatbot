import { describe, it, expect } from "vitest";
import { createWechatOptionSet } from "../src/wechat-options.js";

const set = () =>
  createWechatOptionSet(
    [
      { number: 1, value: "a" },
      { number: 2, value: "b" },
    ],
    [0],
  );

describe("微信文字选项（ADR-0020）", () => {
  it("整条纯数字且命中展示编号才算选择", () => {
    expect(set().resolve("1")).toEqual({ kind: "chosen", value: "a" });
    expect(set().resolve(" 2 ")).toEqual({ kind: "chosen", value: "b" });
  });

  it("取消编号单独返回，不当成普通选项", () => {
    expect(set().resolve("0")).toEqual({ kind: "cancel" });
  });

  it("越界数字是未命中，不是选择", () => {
    expect(set().resolve("3")).toEqual({ kind: "miss" });
  });

  it("含其它字符的一律按正文处理", () => {
    for (const text of ["1 ok", "1.", "+1", "-1", "一", "", "1\n2"]) {
      expect(set().resolve(text)).toEqual({ kind: "miss" });
    }
  });

  it("编号来自展示快照：后续重排不影响已发出的编号", () => {
    const options = set();
    expect(options.numbers).toEqual([1, 2]);
    expect(options.resolve("1")).toEqual({ kind: "chosen", value: "a" });
  });
});
