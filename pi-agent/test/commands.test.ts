import { describe, it, expect } from "vitest";
import {
  classifyCommand,
  nativeCommandById,
  NATIVE_COMMANDS,
  type PluginSource,
} from "../src/commands.js";

const SOURCES = new Map<string, PluginSource>([
  ["skill:review", "skill"],
  ["summarize", "prompt"],
  ["wechat-foo", "extension"],
]);

describe("classifyCommand", () => {
  it("detects stop with slash, bare, and esc aliases", () => {
    expect(classifyCommand("stop", SOURCES)).toEqual({
      kind: "native",
      id: "stop",
    });
    expect(classifyCommand("/stop", SOURCES)).toEqual({
      kind: "native",
      id: "stop",
    });
    expect(classifyCommand("esc", SOURCES)).toEqual({
      kind: "native",
      id: "stop",
    });
    expect(classifyCommand("/esc", SOURCES)).toEqual({
      kind: "native",
      id: "stop",
    });
  });

  it("is case-insensitive and trims", () => {
    expect(classifyCommand("  STOP  ", SOURCES).kind).toBe("native");
    expect(classifyCommand("  /Compact", SOURCES)).toEqual({
      kind: "native",
      id: "compact",
    });
  });

  it("detects native commands with slash only (new)", () => {
    expect(classifyCommand("/new", SOURCES)).toEqual({
      kind: "native",
      id: "new",
    });
    // 裸 new 不应触发，避免聊天中误判
    expect(classifyCommand("new", SOURCES).kind).toBe("message");
  });

  it("detects skill / prompt / extension plugin commands", () => {
    expect(classifyCommand("/skill:review args", SOURCES)).toEqual({
      kind: "plugin",
      name: "skill:review",
      source: "skill",
      raw: "/skill:review args",
    });
    expect(classifyCommand("/summarize this", SOURCES)).toEqual({
      kind: "plugin",
      name: "summarize",
      source: "prompt",
      raw: "/summarize this",
    });
    expect(classifyCommand("/wechat-foo", SOURCES)).toEqual({
      kind: "plugin",
      name: "wechat-foo",
      source: "extension",
      raw: "/wechat-foo",
    });
  });

  it("treats unknown slash text as a plain message", () => {
    expect(classifyCommand("/unknown-cmd", SOURCES)).toEqual({
      kind: "message",
      raw: "/unknown-cmd",
    });
    expect(classifyCommand("/etc/hosts", SOURCES)).toEqual({
      kind: "message",
      raw: "/etc/hosts",
    });
  });

  it("returns message for a normal message", () => {
    expect(classifyCommand("hello there", SOURCES)).toEqual({
      kind: "message",
      raw: "hello there",
    });
    expect(classifyCommand("", SOURCES)).toEqual({
      kind: "message",
      raw: "",
    });
  });
});

describe("NATIVE_COMMANDS", () => {
  it("marks stop / compact / new as exempt", () => {
    expect(nativeCommandById("stop").exempt).toBe(true);
    expect(nativeCommandById("compact").exempt).toBe(true);
    expect(nativeCommandById("new").exempt).toBe(true);
  });

  it("does not mark refresh / status / help as exempt", () => {
    // /refresh 默认开启但仍可在面板关闭（ADR-0026 D6）：它是取回结果的入口，不是紧急中止。
    expect(nativeCommandById("refresh").exempt).toBe(false);
    expect(nativeCommandById("status").exempt).toBe(false);
    expect(nativeCommandById("help").exempt).toBe(false);
  });

  it("lists the native commands", () => {
    expect(NATIVE_COMMANDS.map((c) => c.id).sort()).toEqual([
      "archive",
      "compact",
      "help",
      "history",
      "new",
      "refresh",
      "reload",
      "resume",
      "status",
      "stop",
    ]);
  });

  it("/reload 是原生命令且豁免：手机上改完配置也要能用", () => {
    expect(classifyCommand("/reload", SOURCES)).toEqual({
      kind: "native",
      id: "reload",
    });
    expect(nativeCommandById("reload").exempt).toBe(true);
    // 不是靠插件穿透把 "/reload" 当文本送给模型。
    expect(classifyCommand("/reload", SOURCES).kind).not.toBe("plugin");
  });

  it("会话管理命令恒可用：名单满时否则无法靠归档腾位（ADR-0018）", () => {
    expect(nativeCommandById("archive").exempt).toBe(true);
    expect(nativeCommandById("resume").exempt).toBe(true);
  });
});

describe("/history（ADR-0022）", () => {
  it("是原生命令且豁免，能带自然语言参数", () => {
    expect(classifyCommand("/history", SOURCES)).toEqual({ kind: "native", id: "history" });
    expect(classifyCommand("/history 上周聊的信用卡额度", SOURCES)).toEqual({
      kind: "native",
      id: "history",
      args: "上周聊的信用卡额度",
    });
    expect(nativeCommandById("history").exempt).toBe(true);
  });

  it("只有 /history 收参数：其它命令多写一个字就是普通正文", () => {
    expect(classifyCommand("/resume 1", SOURCES).kind).toBe("message");
    expect(classifyCommand("/historyx 内容", SOURCES).kind).toBe("message");
    // 多余空格或只有空白参数按「不带参数」处理，不退化成正文。
    expect(classifyCommand("/history   ", SOURCES)).toEqual({ kind: "native", id: "history" });
  });
});
