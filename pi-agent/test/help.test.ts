import { describe, it, expect } from "vitest";
import {
  BASE_COMMANDS_HEADING,
  DYNAMIC_COMMANDS_HEADING,
  buildHelpText,
  type HelpCommandEntry,
} from "../src/help.js";

const native: HelpCommandEntry[] = [
  { trigger: "/stop（esc）", description: "中止当前轮次" },
  { trigger: "/compact", description: "压缩上下文" },
  { trigger: "/help", description: "本命令清单" },
];

const plugin: HelpCommandEntry[] = [
  { trigger: "/summarize", description: "总结" },
];

describe("buildHelpText", () => {
  it("说明在前、基础命令其次、动态命令最后", () => {
    const text = buildHelpText({ timeoutSeconds: 180, native, plugin });
    const lines = text.split("\n");
    expect(lines[0]).toBe("说明：");
    expect(text.indexOf(BASE_COMMANDS_HEADING)).toBeGreaterThan(
      text.indexOf("不活跃超时"),
    );
    expect(text.indexOf("/stop（esc）")).toBeGreaterThan(
      text.indexOf(BASE_COMMANDS_HEADING),
    );
    // 技能 / 插件命令与基础命令分段：base 段里不能夹着动态命令。
    const basePart = text.slice(
      text.indexOf(BASE_COMMANDS_HEADING),
      text.indexOf(DYNAMIC_COMMANDS_HEADING),
    );
    expect(basePart).toContain("/help");
    expect(basePart).not.toContain("/summarize");
    expect(text.indexOf("/summarize")).toBeGreaterThan(
      text.indexOf(DYNAMIC_COMMANDS_HEADING),
    );
  });

  it("动态段为空也说清楚，不留一个空标题", () => {
    const text = buildHelpText({ timeoutSeconds: 60, native, plugin: [] });
    expect(text).toContain(DYNAMIC_COMMANDS_HEADING);
    expect(text).toContain("（当前项目没有可用的技能 / 插件命令）");
  });

  it("基础命令段标题点明「任何时候可用」，动态段点明「随项目与扩展变化」", () => {
    expect(BASE_COMMANDS_HEADING).toContain("任何时候可用");
    expect(DYNAMIC_COMMANDS_HEADING).toContain("随项目与扩展变化");
  });

  it("动态拼接生效的超时秒数", () => {
    expect(buildHelpText({ timeoutSeconds: 300, native, plugin })).toContain(
      "当前 300 秒无进展",
    );
    expect(buildHelpText({ timeoutSeconds: 60, native, plugin })).toContain(
      "当前 60 秒无进展",
    );
  });

  it("只列出传入的命令（不自行过滤）", () => {
    const text = buildHelpText({ timeoutSeconds: 180, native: [], plugin: [] });
    expect(text).not.toContain("/stop");
    expect(text).toContain(BASE_COMMANDS_HEADING);
  });

  it("含用户需知的 5 条固定限制", () => {
    const text = buildHelpText({ timeoutSeconds: 180, native, plugin });
    expect(text).toContain("纯文本回复");
    expect(text).toContain("不流式");
    expect(text).toContain("忙时排队");
    expect(text).toContain("依赖 pi 常驻");
    expect(text).toContain("媒体限制");
  });
});
