import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFile, stat, writeFile, appendFile } from "node:fs/promises";

// ── 模块 mock ──────────────────────────────────────────────────────────
const h = vi.hoisted(() => ({
  bots: [] as any[],
  logCalls: [] as Array<{ level: string; event: string; data?: any }>,
  /** 用例挂钩：bot.start() 一进轮询就投一条报文（模拟「首轮 poll 快于回放」）。 */
  onStart: null as null | (() => Promise<void> | void),
  /** 用例挂钩：让切换分隔提示发送失败（ADR-0021 的未送达分支）。 */
  failSeparator: false,
  /** 用例挂钩：只让前 N 次分隔发送失败，用来走到「补发」那一支。 */
  failSeparatorTimes: 0,
  /** 用例挂钩：登录不能复用凭证，必须扫码（ADR-0019 的自动连接停止点）。 */
  loginNeedsQr: false,
}));

vi.mock("qrcode-terminal", () => ({ default: { generate: vi.fn() } }));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/fake/agent",
  CONFIG_DIR_NAME: ".pi",
  // 名单列举（ADR-0018）：默认没有其它会话，用例可按需覆写。
  SessionManager: {
    list: vi.fn(async () => []),
    open: vi.fn(() => ({ getCwd: () => "/proj" })),
  },
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }),
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  appendFile: vi.fn(async () => {}),
  stat: vi.fn(async () => ({ isFile: () => true, isDirectory: () => true })),
  mkdtemp: vi.fn(async (prefix: string) => `${prefix}xyz`),
  unlink: vi.fn(async () => {}),
}));

vi.mock("@wechatbot/wechatbot", async () => {
  // stripMarkdown 用**真实现**：替身成恒等函数会把「编号被清洗掉」这类回归藏在 mock 里
  // （/resume 菜单曾经就这么丢过序号，见 test/session-menu.test.ts）。
  const actual = await vi.importActual<typeof import("@wechatbot/wechatbot")>(
    "@wechatbot/wechatbot",
  );
  class FakeWeChatBot {
    reply = vi.fn(async (...args: any[]) => {
      if (String(args[1] ?? "").startsWith("=== 会话已切换 ===")) {
        if (h.failSeparator) throw new Error("send failed");
        if (h.failSeparatorTimes > 0) {
          h.failSeparatorTimes -= 1;
          throw new Error("send failed");
        }
      }
    });
    sendTyping = vi.fn(async () => {});
    stopTyping = vi.fn(async () => {});
    login = vi.fn(async (options: any = {}) => {
      if (h.loginNeedsQr) {
        // 与 SDK 一致：凭证不能复用时只能等扫码；signal 中止后 login 拒绝。
        options.callbacks?.onQrUrl?.("https://qr.example/x");
        await new Promise((_resolve, reject) => {
          const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (options.signal?.aborted) return abort();
          const timer = setTimeout(
            () => reject(new Error("login was not stopped before showing a QR code")),
            500,
          );
          options.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            abort();
          });
        });
      }
      return { accountId: "acct1", userId: "user1" };
    });
    // 用例钩子：进入轮询的那一刻投一条报文（模拟平台首轮 poll 快于回放）。
    start = vi.fn(async () => {
      await h.onStart?.();
    });
    stop = vi.fn(() => {});
    getCredentials = vi.fn(() => ({ accountId: "acct1", userId: "user1" }));
    onMessageCb: any;
    onMessage = vi.fn((cb: any) => {
      this.onMessageCb = cb;
    });
    on = vi.fn();
    constructor() {
      h.bots.push(this);
    }
  }
  return {
    WeChatBot: FakeWeChatBot,
    createLogger: () => ({
      child: () => {
        const record =
          (level: string) => (event: string, data?: any) =>
            h.logCalls.push({ level, event, data });
        return {
          info: vi.fn(record("info")),
          debug: vi.fn(record("debug")),
          warn: vi.fn(record("warn")),
          error: vi.fn(record("error")),
        };
      },
    }),
    stripMarkdown: actual.stripMarkdown,
  };
});

import wechatBridge, { __resetSessionNavigationStateForTests } from "../src/index.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_TIMEOUT_SECONDS } from "../src/settings.js";
import qrTerminal from "qrcode-terminal";

// ── 假 pi / ctx ────────────────────────────────────────────────────────

type Handler = (event: any, ctx: any) => any;
const testHandlers: Array<Map<string, Handler[]>> = [];

function makeFakePi() {
  const handlers = new Map<string, Handler[]>();
  testHandlers.push(handlers);
  const commands = new Map<
    string,
    { description: string; handler: (...a: any[]) => any }
  >();
  const tools: any[] = [];
  // 命令级 ctx：pi 的扩展命令 handler 拿到的那个（含 newSession / switchSession）。
  const commandCtx = makeFakeCtx({
    newSession: vi.fn(async () => ({ cancelled: false })),
    switchSession: vi.fn(async () => ({ cancelled: false })),
    reload: vi.fn(async () => {}),
  });
  // pi 的 sendUserMessage 是「发后不管」：签名返回 void（types.d.ts），扩展命令 handler
  // 在后台跑，失败走 runner.emitError 而非 rejection（loader.js:311）。替身必须保持这个
  // 契约，否则会掩盖依赖「派发完成」信号的交接 bug（adr/0014）。
  const commandRuns: Promise<void>[] = [];
  const pi: any = {
    sendUserMessage: vi.fn((content: any, opts?: any) => {
      // 模拟 pi 的 `_tryExecuteExtensionCommand`：expandPromptTemplates + "/name"
      // 会用**命令级 ctx**（含 newSession）执行扩展命令的 handler。
      const text = typeof content === "string" ? content : content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
      if (opts?.deliverAs === "followUp") {
        const input = handlers.get("input")?.[0]?.({ source: "extension", text }, commandCtx);
        void Promise.resolve(input).then(() => handlers.get("before_agent_start")?.[0]?.({ prompt: text, systemPrompt: "S" }, commandCtx));
      }
      if (!opts?.expandPromptTemplates) return;
      if (!text.startsWith("/")) return;
      const name = text.slice(1).split(/\s+/)[0];
      const cmd = commands.get(name);
      if (!cmd) return;
      commandRuns.push(
        (async () => {
          await cmd.handler("", commandCtx);
        })(),
      );
    }),
    // pi 的 getCommands() 返回 invocationName（单实例时就是注册名）：桥在派发内部命令前
    // 据此确认命令可用（漏查会把 /wechat-internal-session 当普通 prompt 送给模型）。
    getCommands: vi.fn(() =>
      [...commands.keys()].map((name) => ({
        name,
        description: "",
        source: "extension",
        sourceInfo: { path: "/x/src/index.ts" },
      })),
    ),
    on: vi.fn((event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }),
    registerCommand: vi.fn((name: string, opts: any) =>
      commands.set(name, opts),
    ),
    registerTool: vi.fn((tool: any) => tools.push(tool)),
    // 积压超限时整批转存到 TUI（adr/0015）：display 为 true 但不触发 turn。
    sendMessage: vi.fn(),
  };
  /** 等后台命令 handler 跑完（sendUserMessage 是发后不管，测试需显式等待）。 */
  const flushCommands = async (): Promise<void> => {
    while (commandRuns.length > 0) await Promise.all(commandRuns.splice(0));
  };
  return { pi, handlers, commands, tools, commandCtx, flushCommands };
}

function makeFakeCtx(overrides: any = {}): any {
  return {
    cwd: "/proj",
    ui: {
      theme: {
        fg: (_k: string, v: string) => v,
        bold: (s: string) => s,
        dim: (s: string) => s,
      },
      setStatus: vi.fn(),
      notify: vi.fn(),
      select: vi.fn(async () => "Cancel"),
      custom: vi.fn(async () => {}),
    },
    isIdle: vi.fn(() => true),
    abort: vi.fn(),
    compact: vi.fn(),
    // 事件 ctx 没有会话控制方法（pi 1.4）：newSession 只在命令 ctx 上（见 makeFakePi.commandCtx）。
    sessionManager: {
      getEntries: vi.fn(() => []),
      // 微信名单用会话文件路径做身份（ADR-0018）；给稳定路径，用例可覆写。
      getSessionFile: vi.fn(() => "/sessions/current.jsonl"),
    },
    getContextUsage: vi.fn(() => undefined),
    model: undefined,
    modelRegistry: { isUsingOAuth: vi.fn(() => false) },
    ...overrides,
  };
}

function makeMsg(text: string, over: any = {}): any {
  return {
    userId: "user1",
    text,
    type: "text",
    timestamp: new Date(),
    images: [],
    voices: [],
    files: [],
    videos: [],
    raw: {},
    _contextToken: "",
    ...over,
  };
}

/** 带报文身份的入站消息（去重与归组都要读 raw.client_id）。 */
function wireMsg(
  text: string,
  clientId: string,
  platformTime: Date,
  over: any = {},
): any {
  return makeMsg(text, { raw: { client_id: clientId }, timestamp: platformTime, ...over });
}

async function connect(pi: any, commands: Map<string, any>, ctx: any) {
  wechatBridge(pi);
  await commands.get("wechat")!.handler(undefined, ctx);
}

function bot(): any {
  return h.bots[h.bots.length - 1];
}

async function fire(
  handlers: Map<string, Handler[]>,
  event: string,
  payload: any,
  ctx: any,
) {
  for (const fn of handlers.get(event) ?? []) {
    await fn(payload, ctx);
  }
}

const ENOENT = () => {
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};

beforeEach(() => {
  __resetSessionNavigationStateForTests();
  h.bots.length = 0;
  h.logCalls.length = 0;
  h.onStart = null;
  h.failSeparator = false;
  h.failSeparatorTimes = 0;
  h.loginNeedsQr = false;
  vi.mocked(qrTerminal.generate).mockClear();
  vi.mocked(stat).mockReset();
  vi.mocked(writeFile).mockReset();
  vi.mocked(writeFile).mockImplementation(async () => {});
  vi.mocked(readFile).mockImplementation(async () => ENOENT());
});

afterEach(async () => {
  __resetSessionNavigationStateForTests();
  for (const handlers of testHandlers.splice(0)) {
    await fire(handlers, "session_shutdown", {}, makeFakeCtx());
  }
  vi.useRealTimers();
  // 远端豁免接口挂在 globalThis 上，跨用例必须清理（ADR-0014）。
  delete (globalThis as { __confirmGateApi?: unknown }).__confirmGateApi;
});

// ── 用例 ───────────────────────────────────────────────────────────────

describe("发送者白名单鉴权（ADR-0010）", () => {
  beforeEach(() => {
    vi.mocked(writeFile).mockClear();
  });

  it("首用户配对：持久化 allowedUserId 并回发欢迎语", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello owner"));

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(bot().reply).toHaveBeenCalled(); // 欢迎语
    // saveUser 持久化 allowedUserId 到用户级 wechatbot.json
    await vi.waitFor(() => {
      expect(vi.mocked(writeFile)).toHaveBeenCalled();
    });
    const saved = vi
      .mocked(writeFile)
      .mock.calls.find((c) => String(c[0]).endsWith("wechatbot.json"));
    expect(saved).toBeTruthy();
    expect(String(saved![1])).toContain("allowedUserId");
    expect(String(saved![1])).toContain("user1");
  });

  it("未授权发送者被静默丢弃：不处理、不回复、无欢迎语", async () => {
    const { pi, handlers, commands } = makeFakePi();
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechat-bridge.lock")
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : JSON.stringify({ allowedUserId: "owner" }),
    );
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // reloadConfig 加载 allowedUserId
    const onMsg = bot().onMessageCb;

    const stranger = makeMsg("hello stranger");
    stranger.userId = "stranger";
    await onMsg(stranger);

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(bot().reply).not.toHaveBeenCalled();
  });

  it("白名单内的发送者正常处理", async () => {
    const { pi, handlers, commands } = makeFakePi();
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechat-bridge.lock")
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : JSON.stringify({ allowedUserId: "user1" }),
    );
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello authorized"));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("未授权发送者的命令（含豁免命令）同样被静默丢弃", async () => {
    const { pi, handlers, commands, commandCtx } = makeFakePi();
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechat-bridge.lock")
        ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
        : JSON.stringify({ allowedUserId: "owner" }),
    );
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // reloadConfig 加载 allowedUserId
    const onMsg = bot().onMessageCb;

    // /new 是豁免命令（恒可用、不可关闭），/status 是默认关闭原生命令——
    // 二者都应被白名单拦截，证明鉴权优先级高于命令豁免，陌生人无法以宿主权限触发命令。
    for (const text of ["/new", "/status"]) {
      const stranger = makeMsg(text);
      stranger.userId = "stranger";
      await onMsg(stranger);
    }

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(bot().reply).not.toHaveBeenCalled();
    expect(commandCtx.newSession).not.toHaveBeenCalled(); // /new 未触发会话重建
  });

  it("配对后第二个不同发送者立即被拒绝（无需等待落盘）", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello owner")); // 未设 allowedUserId → user1 配对并持久化

    const stranger = makeMsg("hello stranger");
    stranger.userId = "stranger";
    await onMsg(stranger);

    // 配对后内存态立即锁定：仅 owner 被处理一次（另加一次欢迎语），陌生人被拒。
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(bot().reply).toHaveBeenCalledTimes(1);
  });
});

describe("桥接层薄 journal（ADR-0011）", () => {
  beforeEach(() => {
    vi.mocked(appendFile).mockClear();
  });

  it("文本消息入队前写 admitted，回复成功后写 settled", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello journal"));

    const admitCall = vi
      .mocked(appendFile)
      .mock.calls.find(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"admitted"'),
      );
    expect(admitCall).toBeTruthy();
    expect(String(admitCall![1])).toContain("hello journal");

    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "reply" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    const settleCall = vi
      .mocked(appendFile)
      .mock.calls.find(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"settled"'),
      );
    expect(settleCall).toBeTruthy();
  });

  it("重连后回放未结算的文本 turn，不触发欢迎语", async () => {
    const { pi, commands } = makeFakePi();
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-journal.jsonl")) {
        return (
          JSON.stringify({
            kind: "admitted",
            turnId: "t1",
            userId: "user1",
            text: "replayed hello",
            type: "text",
            contextToken: "ct",
            timestamp: "",
            cwd: "/proj",
            sessionPath: "/sessions/current.jsonl",
          }) + "\n"
        );
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringMatching(/^\[wechat\] \[[^\]]+\] replayed hello$/),
      {
      deliverAs: "followUp",
    });
    expect(bot().reply).not.toHaveBeenCalled();
  });

  it("会话关闭后 in-flight turn 不写 settled，留待重连回放", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello before crash")); // admit + in-flight，尚未 settle

    // 模拟崩溃/会话关闭：shutdownBot 清空 activeTurn 与 pendingTurns，但不结算 journal。
    await fire(handlers, "session_shutdown", {}, ctx);

    // in-flight turn 未被结算：journal 保留「有 admitted 无 settled」，供重连回放。
    const settled = vi
      .mocked(appendFile)
      .mock.calls.some(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"settled"'),
      );
    expect(settled).toBe(false);
  });

  it("回复发送失败不写 settled，留待崩溃回放（P1 回归）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello reply-fail")); // 配对 + 欢迎语 + admit + in-flight

    // 之后让回复发送（bot.reply）失败一次，模拟网络故障。
    bot().reply.mockRejectedValueOnce(new Error("network down"));

    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "reply" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    // 回发失败：不写 settled，admitted 仍在，崩溃回放会重新处理（至少一次）。
    const settled = vi
      .mocked(appendFile)
      .mock.calls.some(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"settled"'),
      );
    expect(settled).toBe(false);
  });
});

describe("turn 串行化（核心链路）", () => {
  it("一次一条 in-flight，agent_settled 回复后推进队列", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const msgA = makeMsg("hello A");
    const msgB = makeMsg("hello B");

    await onMsg(msgA);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringMatching(/^\[wechat\] \[[^\]]+\] hello A$/),
      {
      deliverAs: "followUp",
    });

    await onMsg(msgB); // 忙时入队，不直接发送
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "reply A" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    // 首条消息先回发欢迎语，故第 1 次 reply 是欢迎语、第 2 次才是回复 A
    expect(bot().reply).toHaveBeenNthCalledWith(2, msgA, "reply A");
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    // 时间行按会话 60 秒节流：B 紧跟 A，因此**不带**时间行（adr/0016 呈现层节流）。
    expect(pi.sendUserMessage).toHaveBeenLastCalledWith("[wechat] hello B", {
      deliverAs: "followUp",
    });

    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "reply B" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    expect(bot().reply).toHaveBeenNthCalledWith(3, msgB, "reply B");
  });

  it("stop 中止当前轮次并把积压折叠进下一条", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello A")); // in-flight
    await onMsg(makeMsg("hello B")); // queued
    await onMsg(makeMsg("hello C")); // queued
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    await fire(handlers, "agent_start", {}, ctx); // 设置 currentAbort

    const stopMsg = makeMsg("stop");
    await onMsg(stopMsg);
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    expect(bot().reply).toHaveBeenCalledWith(stopMsg, "Aborted current turn.");

    // agent_settled（aborted）：静默，不推进队列（preserve 标志）
    await fire(handlers, "agent_settled", {}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    await onMsg(makeMsg("hello D"));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    const content = pi.sendUserMessage.mock.calls[1][0];
    expect(content).toContain("hello B");
    expect(content).toContain("hello C");
    expect(content).toContain("Current WeChat message:");
    expect(content).toContain("hello D");

    // 折叠的 B/C 与 aborted 的 A 均写 settled（终结路径全覆盖，adr/0011）。
    const settleCalls = vi
      .mocked(appendFile)
      .mock.calls.filter(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"settled"'),
      );
    expect(settleCalls).toHaveLength(3);
  });

  it("agent_end 多次触发只回复一次，取最后一次 summary", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const msg = makeMsg("hello");
    await onMsg(msg);

    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "partial A" }] },
        ],
      },
      ctx,
    );
    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "final B" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    expect(bot().reply).toHaveBeenCalledWith(msg, "final B");
    const finalReplies = bot().reply.mock.calls.filter(
      (c: any[]) => c[1] === "final B",
    );
    expect(finalReplies).toHaveLength(1);
  });
});

describe("命令门禁", () => {
  it("默认关闭的原生命令被拒绝且不触达 pi", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const statusMsg = makeMsg("/status");
    await onMsg(statusMsg);
    expect(bot().reply).toHaveBeenCalledWith(
      statusMsg,
      "命令 /status 未在微信端启用（用 /wechat-setting 配置）。",
    );
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("豁免命令 stop 恒可用（无活动轮次时回复 No active turn）", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const stopMsg = makeMsg("stop");
    await onMsg(stopMsg);
    expect(bot().reply).toHaveBeenCalledWith(stopMsg, "No active turn.");
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("插件命令默认关闭；开启后以 expandPromptTemplates 穿透", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      { name: "review", source: "skill", description: "审阅" },
    ]);
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // reloadConfig 填充 pluginSources
    const onMsg = bot().onMessageCb;

    // 默认关：拒绝
    await onMsg(makeMsg("/review"));
    expect(bot().reply).toHaveBeenCalledWith(
      expect.anything(),
      "命令 /review 未在微信端启用（用 /wechat-setting 配置）。",
    );
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    // 用户级开启 review：skill 命令作为 turn 穿透
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith("wechat-bridge.lock")) ENOENT(); // 用例里锁文件不存在
      if (String(path).startsWith("/fake/agent")) {
        return JSON.stringify({ commands: { review: "on" } });
      }
      return JSON.stringify({});
    });
    await fire(handlers, "session_start", {}, ctx); // 重新加载配置
    const msg = makeMsg("/review");
    await onMsg(msg);
    expect(pi.sendUserMessage).toHaveBeenCalledWith("/review", {
      deliverAs: "followUp",
      expandPromptTemplates: true,
    });
  });
});

/** 不活跃超时阈值（毫秒）：跟 settings 的默认值走，阈值改动不会让用例假通过。 */
const TIMEOUT_MS = DEFAULT_TIMEOUT_SECONDS * 1000;

describe("不活跃超时接线", () => {
  it("超过阈值通知一次，重复推进不再通知", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello"));
    await fire(handlers, "agent_start", {}, ctx);

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    // 第 1 次 reply 是首条消息的欢迎语，第 2 次才是超时通知
    expect(bot().reply).toHaveBeenCalledTimes(2);
    expect(bot().reply.mock.calls[1][1]).toContain("无进展");
    // 阈值是 60 秒：提示里写的就是当前生效值，而不是写死的老文案。
    expect(bot().reply.mock.calls[1][1]).toContain(`${DEFAULT_TIMEOUT_SECONDS} 秒`);
    expect(bot().reply.mock.calls[1][1]).toContain("不回复即继续等待");

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect(bot().reply).toHaveBeenCalledTimes(2);
  });

  it("活动事件（message_update）重置计时", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello"));
    await fire(handlers, "agent_start", {}, ctx);

    const half = TIMEOUT_MS / 2;
    await vi.advanceTimersByTimeAsync(half);
    await fire(
      handlers,
      "message_update",
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "progress" }],
        },
      },
      ctx,
    );
    await vi.advanceTimersByTimeAsync(half); // 距 touch 仅半个阈值
    expect(bot().reply).toHaveBeenCalledTimes(1); // 仅欢迎语，无超时通知

    await vi.advanceTimersByTimeAsync(half); // 距 touch 满阈值
    expect(bot().reply).toHaveBeenCalledTimes(2);
  });
});

describe("sendUserMessage 重试", () => {
  it("指数退避重试，最终失败丢弃并通知微信用户", async () => {
    vi.useFakeTimers();
    vi.mocked(appendFile).mockClear();
    const { pi, commands } = makeFakePi();
    pi.sendUserMessage.mockRejectedValue(new Error("boom"));
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const msg = makeMsg("hello");
    const p = onMsg(msg);
    await vi.runAllTimersAsync();
    await p;

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(4);
    expect(bot().reply).toHaveBeenCalledWith(msg, "[bridge] 消息处理失败：boom");

    // 最终失败也写 settled，避免崩溃回放无限重试同一条已终结 turn（adr/0011）。
    const settleCall = vi
      .mocked(appendFile)
      .mock.calls.find(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"settled"'),
      );
    expect(settleCall).toBeTruthy();
  });
});

describe("wechat_attach 工具", () => {
  it("无活动轮次时拒绝，校验文件后入队", async () => {
    const { pi, commands, tools } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;
    const attach = tools.find((t) => t.name === "wechat_attach");

    // 无活动轮次
    await expect(attach.execute("id", { paths: ["/a.txt"] })).rejects.toThrow(
      "only be used while replying",
    );

    await onMsg(makeMsg("hello")); // 建立活动轮次

    // stat 返回非文件 → 拒绝
    vi.mocked(stat).mockResolvedValueOnce({ isFile: () => false } as any);
    await expect(attach.execute("id", { paths: ["/dir"] })).rejects.toThrow(
      "Not a file",
    );

    // 正常文件 → 入队
    vi.mocked(stat).mockResolvedValueOnce({ isFile: () => true } as any);
    const result = await attach.execute("id", {
      paths: ["/a.txt", "/b.txt"],
    });
    expect(result.content[0].text).toContain("2");
    expect(result.details.paths).toEqual(["/a.txt", "/b.txt"]);
  });

  it("附件超过上限时拒绝", async () => {
    const { pi, commands, tools } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;
    const attach = tools.find((t) => t.name === "wechat_attach");

    await onMsg(makeMsg("hello")); // 建立活动轮次
    vi.mocked(stat).mockResolvedValue({ isFile: () => true } as any);

    const ten = Array.from({ length: 10 }, (_, i) => `/a${i + 1}.txt`);
    await attach.execute("id", { paths: ten });

    await expect(
      attach.execute("id", { paths: ["/overflow.txt"] }),
    ).rejects.toThrow("Attachment limit reached");
  });
});

describe("agent_start 替代计时器不误报（审查 P1）", () => {
  it("auto-retry 二次 agent_start 会 disarm 旧计时器，只通知一次", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello"));
    await fire(handlers, "agent_start", {}, ctx); // timer1（阈值）
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 10_000);

    // auto-retry：再次 agent_start，应先 disarm timer1 再 arm timer2
    await fire(handlers, "agent_start", {}, ctx);
    await vi.advanceTimersByTimeAsync(10_000); // 满阈值：若未 disarm，timer1 会在此误报
    expect(bot().reply).toHaveBeenCalledTimes(1); // 仅欢迎语，timer1 未误报

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 10_000); // timer2 到期
    expect(bot().reply).toHaveBeenCalledTimes(2);
    expect(bot().reply.mock.calls[1][1]).toContain("无进展");
  });
});

describe("扩展命令穿透错误处理（审查 P3）", () => {
  it("sendUserMessage 同步拒绝时向微信返回边界安全回执", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      {
        name: "extcmd",
        source: "extension",
        description: "扩展",
        sourceInfo: { path: "/fake/ext.ts" },
      },
    ]);
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-bridge.lock")) ENOENT(); // 用例里锁文件不存在
      if (p.startsWith("/fake/agent"))
        return JSON.stringify({ commands: { extcmd: "on" } });
      if (p.startsWith("/proj")) return JSON.stringify({});
      return "export default function ext() {}"; // 非交互型扩展源码
    });
    pi.sendUserMessage.mockImplementation(() => { throw new Error("dispatch boom"); });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // reloadConfig 填充 pluginSources + 配置
    const onMsg = bot().onMessageCb;

    const msg = makeMsg("/extcmd");
    await onMsg(msg);
    expect(pi.sendUserMessage).toHaveBeenCalledWith("/extcmd", {
      expandPromptTemplates: true,
    });
    expect(bot().reply).toHaveBeenCalledWith(
      msg,
      "扩展命令提交失败：dispatch boom",
    );
  });

  it("只确认提交，同进程拦重投而不落盘", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      { name: "extcmd", source: "extension", description: "扩展", sourceInfo: { path: "/fake/ext.ts" } },
    ]);
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-bridge.lock")) ENOENT();
      if (p.startsWith("/fake/agent")) return JSON.stringify({ commands: { extcmd: "on" } });
      if (p.startsWith("/proj")) return JSON.stringify({});
      return "export default function ext() {}";
    });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const msg = wireMsg("/extcmd", "submitted", new Date());
    await bot().onMessageCb(msg);
    await bot().onMessageCb(msg);
    expect(pi.sendUserMessage).toHaveBeenCalledOnce();
    expect(replyTexts()).toContainEqual(expect.stringContaining("未确认执行结果"));
    await fire(handlers, "session_shutdown", {}, ctx);
    expect(vi.mocked(appendFile).mock.calls.some(([, value]) => value === '{"clientId":"submitted"}\n')).toBe(false);
  });

  it("交互型扩展不入 pluginSources，被当作普通消息转发", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      {
        name: "promptcmd",
        source: "extension",
        description: "弹面板",
        sourceInfo: { path: "/fake/interactive.ts" },
      },
    ]);
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-bridge.lock")) ENOENT(); // 用例里锁文件不存在
      if (p.startsWith("/fake/agent")) return JSON.stringify({});
      if (p.startsWith("/proj")) return JSON.stringify({});
      return "ctx.ui.select('pick');"; // 交互型
    });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const onMsg = bot().onMessageCb;

    const msg = makeMsg("/promptcmd");
    await onMsg(msg);
    // 未被识别为插件命令 → 作为普通消息转发（不带 expandPromptTemplates）
    expect(pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining("/promptcmd"),
      { deliverAs: "followUp" },
    );
    expect(bot().reply).not.toHaveBeenCalledWith(
      msg,
      expect.stringContaining("已触发扩展命令"),
    );
  });
});

describe("桥指标与 journal 可见性（ADR-0013）", () => {
  it("文本 turn 准入后记 journal admitted 事件（含 turnId / userId / depth）", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello counters"));

    const admitted = h.logCalls.find((c) => c.event === "journal admitted");
    expect(admitted).toBeTruthy();
    expect(typeof admitted!.data.turnId).toBe("string");
    expect(admitted!.data.userId).toBe("user1");
    expect(admitted!.data.depth).toBe(0);
  });

  it("轮次终结后记 journal settled 事件（含 turnId）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello settle"));
    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    const settled = h.logCalls.find((c) => c.event === "journal settled");
    expect(settled).toBeTruthy();
    expect(typeof settled!.data.turnId).toBe("string");
  });

  it("模型正文照旧清洗 markdown，桥自写的菜单/回执不清洗（保住选项编号）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 模型正文：`**粗体**` 去掉标记，有序列表编号按 SDK 规则保留不清洗——但不清洗的是桥侧
    // 自写文本，两者不能调换（把菜单交给 stripMarkdown 就会丢掉 `1. ` 序号）。
    await bot().onMessageCb(makeMsg("请粗体回答"));
    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "**重点**：先看仓位" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    expect(replyTexts()).toContain("重点：先看仓位");
  });

  it("/status 追加桥侧计数行，只列非零项", async () => {
    const { pi, handlers, commands } = makeFakePi();
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith("wechatbot.json")) {
        return JSON.stringify({ commands: { status: "on" } });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const onMsg = bot().onMessageCb;

    // 先跑完一轮，让 admitted / settled 计数非零
    await onMsg(makeMsg("hello status"));
    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    const statusMsg = makeMsg("/status");
    await onMsg(statusMsg);

    const statusReply = vi
      .mocked(bot().reply)
      .mock.calls.find((c: any[]) => c[0] === statusMsg);
    expect(statusReply).toBeTruthy();
    expect(String(statusReply![1])).toContain("Bridge: admitted 1 · settled 1");
  });

  it("回放进来的 turn 计入 replayed", async () => {
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-journal.jsonl")) {
        return `${JSON.stringify({
          kind: "admitted",
          turnId: "t-replay",
          userId: "user1",
          text: "replayed hello",
          type: "text",
          contextToken: "ct",
          timestamp: "",
          cwd: "/proj",
          sessionPath: "/sessions/current.jsonl",
        })}\n`;
      }
      if (p.endsWith("wechatbot.json")) {
        return JSON.stringify({ commands: { status: "on" } });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx); // 连接即回放
    await fire(handlers, "session_start", {}, ctx); // 加载 commands.status=on

    const statusMsg = makeMsg("/status");
    await bot().onMessageCb(statusMsg);
    const statusReply = vi
      .mocked(bot().reply)
      .mock.calls.filter((c: any[]) => c[0] === statusMsg)
      .at(-1); // 首个入站消息会先收到欢迎语，/status 的回执在最后
    expect(String(statusReply![1])).toContain("replayed 1");
  });
});

describe("桥指标：dropped / stalled 接线（ADR-0013）", () => {
  /** 启用 /status，并让配置读取与 journal 读取互不干扰。 */
  function mockStatusEnabled(): void {
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith("wechatbot.json")) {
        return JSON.stringify({ commands: { status: "on" } });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
  }

  async function askStatus(onMsg: any): Promise<string> {
    const statusMsg = makeMsg("/status");
    await onMsg(statusMsg);
    const reply = vi
      .mocked(bot().reply)
      .mock.calls.find((c: any[]) => c[0] === statusMsg);
    return String(reply![1]);
  }

  it("不活跃超时触发后 /status 计入 stalled", async () => {
    vi.useFakeTimers();
    mockStatusEnabled();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello stall"));
    await fire(handlers, "agent_start", {}, ctx);
    await vi.advanceTimersByTimeAsync(180_000);

    expect(await askStatus(onMsg)).toContain("stalled 1");
  });

  it("sendUserMessage 重试耗尽后 /status 计入 dropped", async () => {
    vi.useFakeTimers();
    mockStatusEnabled();
    const { pi, handlers, commands } = makeFakePi();
    pi.sendUserMessage.mockRejectedValue(new Error("boom"));
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const onMsg = bot().onMessageCb;

    const sending = onMsg(makeMsg("hello drop"));
    await vi.advanceTimersByTimeAsync(8_000); // 1s + 2s + 4s 退避
    await sending;

    expect(await askStatus(onMsg)).toContain("dropped 1");
  });

  it("积压越过阈值记 queued turns rising，队列清空后记 queued turns drained", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    // m1 立刻成为 active turn，m2–m5 排队 → 深度 4，越过阈值 3
    for (const text of ["m1", "m2", "m3", "m4", "m5"]) {
      await onMsg(makeMsg(text));
    }

    const rising = h.logCalls.find((c) => c.event === "queued turns rising");
    expect(rising).toBeTruthy();
    expect(rising!.level).toBe("warn");
    expect(rising!.data.threshold).toBe(3);
    expect(rising!.data.depth).toBeGreaterThan(3);

    // 逐个推进队列直至清空
    for (let i = 0; i < 5; i++) await fire(handlers, "agent_settled", {}, ctx);

    expect(
      h.logCalls.some((c) => c.event === "queued turns drained"),
    ).toBe(true);
  });

  it("skill 命令入队也观测深度：越过阈值记 queued turns rising", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      { name: "review", source: "skill", description: "审阅" },
    ]);
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith("wechat-bridge.lock")) ENOENT(); // 用例里锁文件不存在
      if (String(path).startsWith("/fake/agent")) {
        return JSON.stringify({ commands: { review: "on" } });
      }
      return JSON.stringify({});
    });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // 填充 pluginSources
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello active")); // 占住 active turn
    for (let i = 0; i < 4; i++) await onMsg(makeMsg("/review")); // 深度 1→4

    const rising = h.logCalls.find((c) => c.event === "queued turns rising");
    expect(rising).toBeTruthy();
    expect(rising!.data.depth).toBe(4);
  });

  it("断开清空积压时记 queued turns drained（不留 rising 无 drained）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    for (const text of ["m1", "m2", "m3", "m4", "m5"]) {
      await onMsg(makeMsg(text));
    }
    expect(h.logCalls.some((c) => c.event === "queued turns rising")).toBe(true);

    await fire(handlers, "session_shutdown", {}, ctx);

    const drained = h.logCalls.find((c) => c.event === "queued turns drained");
    expect(drained).toBeTruthy();
    expect(drained!.data.depth).toBe(0);
  });
});

describe("journal 写盘失败时不谎报成功（ADR-0013）", () => {
  /** 只让 journal 的写入失败，日志 transport 的 appendFile 照常吞掉。 */
  function failJournalWrites(match: (data: string) => boolean): void {
    vi.mocked(appendFile).mockImplementation(async (p: any, data: any) => {
      if (String(p).endsWith("wechat-journal.jsonl") && match(String(data))) {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
    });
  }

  afterEach(() => {
    vi.mocked(appendFile).mockImplementation(async () => {});
  });

  it("admit 写入失败：不记 journal admitted，失败由 journal error 上报", async () => {
    failJournalWrites(() => true);
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("hello no journal"));

    expect(h.logCalls.some((c) => c.event === "journal admitted")).toBe(false);
    expect(h.logCalls.some((c) => c.event === "journal error")).toBe(true);
    // 准入落盘失败不阻断投递（尽力而为），turn 仍然交给 pi
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("settle 写入失败：不记 journal settled，失败由 journal error 上报", async () => {
    failJournalWrites((data) => data.includes('"kind":"settled"'));
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(makeMsg("hello settle fail"));
    await fire(
      handlers,
      "agent_end",
      {
        messages: [
          { role: "assistant", content: [{ type: "text", text: "ok" }] },
        ],
      },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    expect(h.logCalls.some((c) => c.event === "journal admitted")).toBe(true);
    expect(h.logCalls.some((c) => c.event === "journal settled")).toBe(false);
    expect(h.logCalls.some((c) => c.event === "journal error")).toBe(true);
  });
});

// ── 远端豁免接线（ADR-0014）──────────────────────────────────────────────

interface FakeConfirmGate {
  hasLicense: ReturnType<typeof vi.fn>;
  isArmed: ReturnType<typeof vi.fn>;
  arm: ReturnType<typeof vi.fn>;
  disarm: ReturnType<typeof vi.fn>;
}

function installFakeConfirmGate(
  overrides: { licensed?: boolean; armed?: boolean } = {},
): FakeConfirmGate {
  const disarm = vi.fn();
  const gate: FakeConfirmGate = {
    hasLicense: vi.fn(() => overrides.licensed ?? true),
    isArmed: vi.fn(() => overrides.armed ?? true),
    arm: vi.fn(() => (overrides.licensed === false ? undefined : disarm)),
    disarm,
  };
  (globalThis as { __confirmGateApi?: unknown }).__confirmGateApi = {
    hasLicense: gate.hasLicense,
    isArmed: gate.isArmed,
    owners: () => ["wechat"],
    arm: gate.arm,
    status: () => ({
      license: overrides.licensed ?? true,
      armed: overrides.armed ?? true,
      owners: ["wechat"],
      mode: overrides.armed === false ? "licensed-idle" : "armed",
    }),
  };
  return gate;
}

function replyTexts(): string[] {
  return vi.mocked(bot().reply).mock.calls.map((c: any[]) => String(c[1]));
}

describe("远端豁免接线（ADR-0014）", () => {
  it("连接就绪即 arm('wechat')，会话关闭即 disarm（幂等）", async () => {
    const gate = installFakeConfirmGate();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    expect(gate.arm).toHaveBeenCalledWith("wechat");
    expect(gate.disarm).not.toHaveBeenCalled();

    await fire(handlers, "session_shutdown", {}, ctx);
    expect(gate.disarm).toHaveBeenCalledTimes(1);
  });

  it("无豁免接口时连接照常成功（fail-soft，不 arm 也不抛错）", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await expect(connect(pi, commands, ctx)).resolves.toBeUndefined();
    expect(bot()).toBeTruthy();
  });

  it("连接流程中再次 /wechat 被拒绝（adr/0017）：同进程不起第二份传输，豁免只 arm 一次", async () => {
    const gate = installFakeConfirmGate();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);
    const startWechat = commands.get("wechat")!;

    // 两个 startWechat 并发在飞行中（connected 仍为 false）。第二次必须在建 bot / arm 之前
    // 就被拒：同进程两份 poller 共享游标文件，而单例锁对「同 pid + 同出生证明」必须放行
    // （/new 要接管自己的残锁），挡不住这条路（adr/0017）。
    await Promise.all([
      startWechat.handler(undefined, ctx),
      startWechat.handler(undefined, ctx),
    ]);
    expect(h.bots).toHaveLength(1);
    expect(gate.arm).toHaveBeenCalledTimes(1);
    expect(
      h.logCalls.some((c) => c.event === "connect ignored — already connecting"),
    ).toBe(true);

    // 拒绝发生在占用之后，所以 arm / disarm 仍然配平（不泄漏 selector 引用计数）。
    await fire(handlers, "session_shutdown", {}, ctx);
    expect(gate.disarm).toHaveBeenCalledTimes(1);
  });

  it("解除函数抛错（selector 侧 stale ctx）不打断关闭流程：先摘引用再调用，不重放坏引用", async () => {
    const gate = installFakeConfirmGate();
    gate.disarm.mockImplementation(() => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    });
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const activeBot = bot();

    await expect(fire(handlers, "session_shutdown", {}, ctx)).resolves.toBeUndefined();

    expect(activeBot.stop).toHaveBeenCalledTimes(1);
    expect(gate.disarm).toHaveBeenCalledTimes(1);
    expect(h.logCalls.some((c) => c.event === "confirm gate disarm failed")).toBe(true);

    // 引用已摘除：再次关闭不会重放同一个坏解除函数（否则 selector 侧引用计数永不递减）。
    await fire(handlers, "session_shutdown", {}, ctx);
    expect(gate.disarm).toHaveBeenCalledTimes(1);
  });

  it("接口探测抛错：拒绝回执指出接口异常，而不是误导为「没带启动参数」", async () => {
    installFakeConfirmGate();
    (globalThis as { __confirmGateApi?: any }).__confirmGateApi.isArmed = () => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));

    const refusal = replyTexts().find((t) =>
      t.includes("a TUI confirmation prompt would block it"),
    );
    expect(refusal).toContain("the confirm-gate API raised");
    expect(refusal).toContain("This extension ctx is stale");
    expect(refusal).not.toContain("Start pi with --unattended-confirm");
  });

  it("读取闸门方法的 getter 抛错时拒绝替换，不当成未安装", async () => {
    (globalThis as { __confirmGateApi?: unknown }).__confirmGateApi = {
      get hasLicense() { throw new Error("Cannot read gate"); },
    };
    mockFiles({ "wechatbot.json": JSON.stringify({ commands: { status: "on" } }) });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await commands.get("wechat-setting")!.handler(undefined, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands();
    await bot().onMessageCb(makeMsg("/status"));

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(replyTexts().join("\n")).toContain("the confirm-gate API raised: Cannot read gate");
    expect(replyTexts().join("\n")).toContain("confirm-gate API probe failed");
  });

  it("未 armed：/new 直接回执拒绝，不触达 ctx.newSession（不挂起）", async () => {
    const gate = installFakeConfirmGate({ licensed: false, armed: false });
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    expect(gate.arm).toHaveBeenCalledWith("wechat"); // 被拒 → 不占用

    await bot().onMessageCb(makeMsg("/new"));

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(
      replyTexts().some((t) => t.includes("a TUI confirmation prompt would block it")),
    ).toBe(true);
  });

  it("armed + 被扩展取消：回执 cancel，且不残留重连标志（session_start 不重建 bot）", async () => {
    installFakeConfirmGate();
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    commandCtx.newSession.mockResolvedValue({ cancelled: true });
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands(); // 派发是发后不管，命令 handler 在后台跑
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);
    expect(replyTexts().some((t) => t.includes("New session cancelled"))).toBe(true);

    // 若 restartAfterReplace 残留，session_start 会重连并新建 bot —— 必须没有。
    const botsBefore = h.bots.length;
    await fire(handlers, "session_start", {}, ctx);
    expect(h.bots.length).toBe(botsBefore);
  });

  it("armed + 会话替换成功：session_start 自动重连并补发 ack", async () => {
    installFakeConfirmGate();
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const botsBefore = h.bots.length;

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands(); // 派发是发后不管，命令 handler 在后台跑
    // 真实顺序：session_before_switch → session_shutdown（旧实例停 bot）→ session_start（重连）
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    expect(h.bots.length).toBe(botsBefore + 1);
    expect(
      replyTexts().some((t) => t.includes("New session started")),
    ).toBe(true);
  });
});

// ── 无闸门接口时的会话替换（ADR-0024）──────────────────────────────────

// 会弹 session_before_switch 确认框的守卫扩展是向闸门包 import 的，包不在则守卫也加载不了。
// 所以「接口不存在」不等于「有风险」：放行派发，改用 ui_prompt_* 事后观测。
describe("无闸门接口时的会话替换（ADR-0024）", () => {
  it("没有闸门接口时 /new 不再拒绝，照常派发到内部命令", async () => {
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands();

    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);
    expect(
      replyTexts().some((t) =>
        t.includes("a TUI confirmation prompt would block it"),
      ),
    ).toBe(false);
    expect(
      h.logCalls.some(
        (c) =>
          c.event ===
          "session replace allowed — no confirm gate in this process",
      ),
    ).toBe(true);
  });

  it("替换在飞时冒出 TUI 框：微信收到等待回执，同一个框只提醒一次", async () => {
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    // 手动控制 newSession 的完成时机：此刻 pendingAfterReconnect 已设、替换未完成。
    let release!: (v: { cancelled: boolean }) => void;
    commandCtx.newSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await vi.waitFor(() => expect(commandCtx.newSession).toHaveBeenCalled());

    await fire(
      handlers,
      "ui_prompt_start",
      { kind: "select", title: "Clear session?" },
      ctx,
    );
    const waiting = replyTexts().filter((t) =>
      t.includes("waiting on a TUI prompt"),
    );
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toContain("Clear session?");
    expect(
      h.logCalls.some((c) => c.event === "tui prompt waiting for a human"),
    ).toBe(true);

    // 提示框未关闭时，第二个请求不能覆盖原替换的交接信息。
    await bot().onMessageCb(makeMsg("/new"));
    expect(replyTexts().join("\n")).toContain("A session change is already in progress");
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);

    // 同一个框重复 start（嵌套/重入）不得重复刷微信。
    await fire(handlers, "ui_prompt_start", { kind: "select" }, ctx);
    expect(
      replyTexts().filter((t) => t.includes("waiting on a TUI prompt")),
    ).toHaveLength(1);

    await fire(handlers, "ui_prompt_end", { kind: "select" }, ctx);
    release({ cancelled: false });
    await flushCommands();
  });

  it("替换只在排队时，旧会话的 TUI 框不发替换回执", async () => {
    const { pi, commands, handlers, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    // 捕获已派发但尚未进入 handler 的请求，与 TUI 偶然出现的框区分开。
    const dispatch = vi.mocked(pi.sendUserMessage).getMockImplementation()!;
    vi.mocked(pi.sendUserMessage).mockImplementation(() => {});
    await bot().onMessageCb(makeMsg("/new"));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    await fire(handlers, "ui_prompt_start", { kind: "select", title: "Pick a model" }, ctx);
    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(replyTexts().join("\n")).not.toContain("waiting on a TUI prompt");

    await fire(handlers, "ui_prompt_end", { kind: "select" }, ctx);
    dispatch(...vi.mocked(pi.sendUserMessage).mock.calls[0]);
    await flushCommands();
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);
  });

  it("没有替换在飞时的 TUI 框不发微信回执（TUI 侧操作不刷屏）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const before = replyTexts().length;

    await fire(
      handlers,
      "ui_prompt_start",
      { kind: "select", title: "Pick a model" },
      ctx,
    );

    expect(replyTexts().length).toBe(before);
    // 仍然留痕：可观测，但不打扰。
    expect(
      h.logCalls.some((c) => c.event === "tui prompt waiting for a human"),
    ).toBe(true);
  });
});

// ── 会话替换后不得再用旧 ctx（pi 1.4 契约）───────────────────────────────

describe("会话替换后的 stale ctx（ADR-0014 回归）", () => {
  it("arm() 抛 stale 错（selector 旧 ctx）时连接照常成功，且不误报 Login failed", async () => {
    const gate = installFakeConfirmGate();
    gate.arm.mockImplementation(() => {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();

    await expect(connect(pi, commands, ctx)).resolves.toBeUndefined();
    expect(bot()).toBeTruthy();
    expect(
      vi.mocked(ctx.ui.notify).mock.calls.some((c: any[]) =>
        String(c[0]).includes("Login failed"),
      ),
    ).toBe(false);
  });

  it("/new 由内部命令的 fresh 命令 ctx 执行：事件 ctx 无 newSession 且替换后失效也不影响", async () => {
    installFakeConfirmGate();
    let stale = false;
    const ctx = makeFakeCtx();
    const ui = ctx.ui;
    Object.defineProperty(ctx, "ui", {
      configurable: true,
      get() {
        if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
        return ui;
      },
    });

    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    // 核心回归：事件 ctx 根本没有 newSession（pi 1.4 只在命令 ctx 上提供）。
    expect(ctx.newSession).toBeUndefined();
    // 最坏时序：派发那一刻起旧 ctx 即视为失效（pi 可能在派发后任意时刻完成替换）。
    // 因此派发后任何 ctx 访问都会被本用例的 ui getter 抓到并 reject。
    const send = vi.mocked(pi.sendUserMessage);
    const dispatchInBackground = send.getMockImplementation()!;
    send.mockImplementation((content: any, opts?: any) => {
      dispatchInBackground(content, opts);
      stale = true;
    });
    await connect(pi, commands, ctx);
    const botsBefore = h.bots.length;

    // 派发 /new 后不得再访问 ctx：若 dispatchMessage 仍 updateStatus(ctx)，这里就会 reject。
    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands(); // 派发是发后不管，命令 handler 在后台跑
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);

    // 真实顺序：session_shutdown（旧实例停 bot）→ session_start（新 ctx 重连并补发 ack）
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, makeFakeCtx());
    expect(h.bots.length).toBe(botsBefore + 1);
    expect(replyTexts().some((t) => t.includes("New session started"))).toBe(true);
  });
});

// ── 内部 /new 命令（adr/0014）───────────────────────────────────────────

describe("内部 /new 命令（adr/0014）", () => {
  it("无待处理微信请求时直接调用：只 notify，不替换会话（防 TUI 误触）", async () => {
    installFakeConfirmGate();
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    const cmd = commands.get("wechat-internal-session");
    expect(cmd).toBeTruthy();
    await cmd!.handler("", commandCtx);

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(commandCtx.ui.notify)
        .mock.calls.some((c: any[]) => String(c[0]).includes("仅由微信桥调用")),
    ).toBe(true);
  });

  it("派发未被执行的残留请求过期后丢弃：不替换会话、只回执提示日志", async () => {
    installFakeConfirmGate();
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 模拟「sendUserMessage 吞掉了派发」：命令 handler 从未执行，pendingNewRequest 残留。
    vi.mocked(pi.sendUserMessage).mockImplementation(() => {});
    vi.useFakeTimers();
    const sent = bot().onMessageCb(makeMsg("/new"));
    await vi.advanceTimersByTimeAsync(0);
    await sent;

    // 派发点已回执「已受理」：即使 handler 永不执行，用户也不会「发了 /new 没反应」。
    expect(replyTexts().some((t) => t.includes("正在开启新会话"))).toBe(true);
    expect(commandCtx.newSession).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(31_000);
    await commands.get("wechat-internal-session")!.handler("", commandCtx);

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(commandCtx.ui.notify)
        .mock.calls.some((c: any[]) => String(c[0]).includes("仅由微信桥调用")),
    ).toBe(true);
    expect(
      h.logCalls.some((c) => c.event === "internal session command invoked without a live WeChat request"),
    ).toBe(true);
  });

  it("内部命令未被以本名注册（被重名消歧）→ 拒绝且不派发，不把内部命令当 prompt 送给模型", async () => {
    installFakeConfirmGate();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    // 模拟 pi 的重名消歧：注册名变成 wechat-internal-session:1，本名不再存在。
    pi.getCommands.mockReturnValue([
      {
        name: "wechat-internal-session:1",
        source: "extension",
        description: "",
        sourceInfo: { path: "/x/src/index.ts" },
      },
    ]);
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("is not registered"))).toBe(true);
    expect(
      h.logCalls.some((c) => c.event === "internal command unavailable — refusing session replace"),
    ).toBe(true);
  });

  it("连续两条 /new：拒绝后一条，不覆盖在飞请求", async () => {
    installFakeConfirmGate();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    // 第一条派发后 handler 尚未执行（真实契约：发后不管）。
    vi.mocked(pi.sendUserMessage).mockImplementation(() => {});

    await bot().onMessageCb(makeMsg("/new"));
    await bot().onMessageCb(makeMsg("/new"));

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyTexts().some((t) => t.includes("already in progress"))).toBe(true);
  });

  it("不出现在 /help 的命令清单里", async () => {
    const { pi, handlers, commands } = makeFakePi();
    pi.getCommands.mockReturnValue([
      {
        name: "wechat-internal-session",
        source: "extension",
        description: "（内部）微信桥专用 /new 通道",
        sourceInfo: { path: "/x/src/index.ts" },
      },
    ]);
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);

    await bot().onMessageCb(makeMsg("/help"));
    expect(replyTexts().join("\n")).not.toContain("wechat-internal-session");
  });
});

// ── 消息完整性（ADR-0015）与来源判定（ADR-0016）─────────────────────────

describe("重投去重（ADR-0015）", () => {
  it("同一 client_id 被投递两次只处理一次，并记 dropped 日志", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;
    const at = new Date();

    await onMsg(wireMsg("hello", "c1", at));
    await onMsg(wireMsg("hello", "c1", at)); // 平台重投

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(true);
  });


  it("立即派发抛错时撤销去重键（同进程重投仍会被处理，不会静默消失）", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;
    // 图片消息走 buildPiContent → bot.download；替身没有 download，必然抛错。
    const img = wireMsg("[image]", "dim1", new Date(), { type: "image" });

    await onMsg(img);
    expect(
      h.logCalls.some((c) => c.event === "dispatch failed — message lost"),
    ).toBe(true);

    // 平台重投同一条报文：去重键已在失败路径撤销，不能被判成重复。
    await onMsg(img);
    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(false);
  });
  /** 去重落盘的调用（mock 的 appendFile 里挑出 wechat-seen.jsonl）。 */
  function seenWrites(): any[][] {
    return vi
      .mocked(appendFile)
      .mock.calls.filter((c) => String(c[0]).endsWith("wechat-seen.jsonl"));
  }

  it("去重标记在 turn 结算时才落盘：派发前崩溃的报文重投后仍会被处理（ADR-0015）", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(wireMsg("hello", "settle1", new Date()));
    // 已派发给 pi、还没结算：此刻崩溃的话，平台重投必须还能被处理。
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(seenWrites()).toHaveLength(0);

    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seenWrites()).toHaveLength(1);
    expect(String(seenWrites()[0]![1])).toContain("settle1");
  });

  it("命令不进 journal：报文身份在处理完当场落盘", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(wireMsg("/help", "cmd1", new Date()));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seenWrites()).toHaveLength(1);
    expect(String(seenWrites()[0]![1])).toContain("cmd1");
  });

  it("不同 client_id 的三条消息就是三次 turn（回复数 = 逻辑消息数）", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;
    const at = new Date();

    for (const id of ["a", "b", "c"]) await onMsg(wireMsg(`msg ${id}`, id, at));
    // 串行：一次只有一条 in-flight，其余排队
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      h.logCalls.some(
        (c) => c.event === "queued turn for pi" && c.data?.queued === 2,
      ),
    ).toBe(true);

    await fire(handlers, "agent_end", {
      messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }],
    }, ctx);
    await fire(handlers, "agent_settled", {}, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
  });
});

describe("拆包批次（ADR-0015）", () => {
  it("一条长消息被平台切成两段：合并成一个 turn、一条 journal 记录", async () => {
    vi.useFakeTimers();
    vi.mocked(appendFile).mockClear();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const at = new Date();
    const head = `HEAD-${"a".repeat(4500)}`;
    const tail = `TAIL-${"b".repeat(4500)}`;
    await onMsg(wireMsg(head, "s1", at));
    await onMsg(wireMsg(tail, "s2", new Date(at.getTime() + 100)));

    // 窗口内不派发
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    const content = pi.sendUserMessage.mock.calls[0]![0] as string;
    expect(content).toContain("HEAD-");
    expect(content).toContain("TAIL-");
    expect(
      h.logCalls.some((c) => c.event === "split batch merged" && c.data?.chunks === 2),
    ).toBe(true);

    const admitted = vi
      .mocked(appendFile)
      .mock.calls.filter(
        (c) =>
          String(c[0]).endsWith("wechat-journal.jsonl") &&
          String(c[1]).includes('"kind":"admitted"') &&
          !JSON.parse(String(c[1])).buffered,
      );
    expect(admitted).toHaveLength(1);
    expect(JSON.parse(String(admitted[0]![1])).replaces).toHaveLength(2);
  });

  it("两条各 4500 字的真实消息（平台时间差 > 300ms）不合并", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    const at = new Date();
    await onMsg(wireMsg(`A-${"a".repeat(4500)}`, "p1", at));
    await onMsg(wireMsg(`B-${"b".repeat(4500)}`, "p2", new Date(at.getTime() + 5000)));
    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1); // 首条先派发，第二条排队
    expect(h.logCalls.some((c) => c.event === "split batch merged")).toBe(false);
  });
});

describe("离线积压（ADR-0015）", () => {
  const old = () => new Date(Date.now() - 5 * 60_000);

  it("/stop 不等待积压窗口或媒体下载", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await bot().onMessageCb(makeMsg("active"));
    await fire(handlers, "agent_start", {}, ctx);
    let finishDownload!: () => void;
    bot().download = vi.fn(() => new Promise<void>((resolve) => { finishDownload = resolve; }));
    await bot().onMessageCb(wireMsg("[image]", "old-image", old(), { type: "image" }));
    await vi.advanceTimersByTimeAsync(350);
    expect(bot().download).toHaveBeenCalled();
    await bot().onMessageCb(makeMsg("/stop"));
    expect(ctx.abort).toHaveBeenCalledOnce();
    finishDownload();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("/stop 不折叠当时仍在归组的离线报文", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const current = bot();
    await current.onMessageCb(makeMsg("active"));
    await current.onMessageCb(makeMsg("already queued"));
    await fire(handlers, "agent_start", {}, ctx);
    await current.onMessageCb(wireMsg("first old", "stop-old-1", old()));
    await current.onMessageCb(wireMsg("second old", "stop-old-2", old()));
    await current.onMessageCb(makeMsg("/stop"));
    expect(ctx.abort).toHaveBeenCalledOnce();
    await fire(handlers, "agent_settled", {}, ctx);
    await vi.advanceTimersByTimeAsync(500);
    expect(pi.sendUserMessage.mock.calls[1]![0]).toEqual(expect.stringContaining("already queued"));
    expect(pi.sendUserMessage.mock.calls[1]![0]).toEqual(expect.stringContaining("Current WeChat message: first old"));
    expect(pi.sendUserMessage.mock.calls[1]![0]).not.toContain("second old");
    await fire(handlers, "agent_settled", {}, ctx);
    expect(pi.sendUserMessage.mock.calls[2]![0]).toContain("second old");
  });

  it("≤ 20 条逐条成 turn", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    for (let i = 0; i < 3; i++) {
      await onMsg(wireMsg(`old ${i}`, `b${i}`, old()));
    }
    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      h.logCalls.some(
        (c) => c.event === "queued turn for pi" && c.data?.queued === 2,
      ),
    ).toBe(true);
  });

  it("慢命令不截断同批拆包，且窗口从批次末尾开始", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const current = bot();
    const boundary = (event: string) => current.on.mock.calls.find(([name]: [string]) => name === event)![1]();
    const timestamp = new Date();
    const head = "x".repeat(4500);
    boundary("batch:start");
    await current.onMessageCb(wireMsg(head, "split-head", timestamp));
    let finishReply!: () => void;
    current.reply.mockImplementationOnce(() => new Promise<void>((resolve) => { finishReply = resolve; }));
    const command = current.onMessageCb(makeMsg("/help"));
    await vi.advanceTimersByTimeAsync(500);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    finishReply();
    await command;
    await current.onMessageCb(wireMsg("tail", "split-tail", new Date(timestamp.getTime() + 100)));
    boundary("batch:end");
    await vi.advanceTimersByTimeAsync(299);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pi.sendUserMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(head + "tail"), { deliverAs: "followUp" });
  });

  it("SDK 同批第 21 条到达前即使暂停也不提前派发", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const current = bot();
    const boundary = (event: string) => current.on.mock.calls.find(([name]: [string]) => name === event)?.[1]();
    boundary("batch:start");
    for (let i = 0; i < 20; i++) await current.onMessageCb(wireMsg(`old ${i}`, `slow-${i}`, old()));
    await vi.advanceTimersByTimeAsync(500);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    await current.onMessageCb(wireMsg("last", "slow-20", old()));
    boundary("batch:end");
    await vi.advanceTimersByTimeAsync(500);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledOnce();
  });

  it("> 20 条整批转存 TUI + 一条 [bridge] 通知，零回复", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    for (let i = 0; i < 21; i++) {
      await onMsg(wireMsg(`old ${i}`, `o${i}`, old()));
    }
    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    const transferred = pi.sendMessage.mock.calls[0]![0];
    expect(transferred.customType).toBe("wechat-backlog");
    expect(transferred.display).toBe(true);
    expect(pi.sendMessage.mock.calls[0]![1]).toEqual({ triggerTurn: false });

    const notices = replyTexts().filter((t) => t.includes("20 条上限"));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.startsWith("[bridge] ")).toBe(true);
    expect(
      h.logCalls.some((c) => c.event === "backlog overflow — archived"),
    ).toBe(true);
  });

  it("归档正文仅所有者可读写，并且不删除既有文件", async () => {
    vi.useFakeTimers();
    const { unlink } = await import("node:fs/promises");
    vi.mocked(unlink).mockClear();
    vi.mocked(writeFile).mockClear();

    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    for (let i = 0; i < 21; i++) {
      await onMsg(wireMsg(`old ${i}`, `k${i}`, old()));
    }
    await vi.advanceTimersByTimeAsync(500);

    const archive = vi.mocked(writeFile).mock.calls.find(([path]) => String(path).includes("wechat-backlog-"));
    expect(archive?.[2]).toMatchObject({ mode: 0o600, flag: "wx", flush: true });
    expect(vi.mocked(unlink).mock.calls.every(([path]) => String(path).endsWith(".lock.gate"))).toBe(true);
  });
  it("归档失败不落去重键，微信只报失败", async () => {
    vi.useFakeTimers();
    const { writeFile } = await import("node:fs/promises");
    vi.mocked(appendFile).mockClear();

    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    // 只让积压归档写盘失败（锁文件与配置写盘仍走正常路径）。按路径判定比
    // mockImplementationOnce 稳：后者会被首条消息配对时 saveUser 的 writeFile 先消耗掉，
    // 归档反而写成功了。
    vi.mocked(writeFile).mockImplementation((async (target: unknown) => {
      if (String(target).includes("wechat-backlog-")) {
        throw new Error("disk full");
      }
    }) as never);
    const onMsg = bot().onMessageCb;
    pi.sendMessage.mockImplementation(() => {
      throw new Error("tui down");
    });

    for (let i = 0; i < 21; i++) {
      await onMsg(wireMsg(`old ${i}`, `x${i}`, old()));
    }
    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    // 两条出路都失败：这批报文既没归档也没进 TUI，绝不能记成「见过」。
    const seenWrites = vi
      .mocked(appendFile)
      .mock.calls.filter((c) => String(c[0]).endsWith("wechat-seen.jsonl"));
    expect(seenWrites).toHaveLength(0);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(replyTexts()).toEqual([expect.stringContaining("归档失败，未转存")]);
    expect(h.logCalls.some((c) => c.event === "backlog archive write failed")).toBe(true);
    // writeFile 的 mock 跨用例共享：恢复成空实现，别波及后面的用例。
    vi.mocked(writeFile).mockImplementation(async () => {});
  });

  it("转存期间断开：已取出的逻辑消息不再派发，并撤销去重键", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    for (let i = 0; i < 21; i++) {
      await onMsg(wireMsg(`old ${i}`, `d${i}`, old()));
    }
    // 一条实时消息：flush 时进 dispatch（不在 overflow 里），用来验证「已取出但未派发」。
    await onMsg(wireMsg("fresh", "f1", new Date()));
    // 转存的最后一步是给微信回执：就在这一步里断开（shutdownBot 会 bot=null / groups.reset()）。
    let shutdown: Promise<void> | undefined;
    bot().reply.mockImplementationOnce(async () => {
      shutdown = fire(handlers, "session_shutdown", {}, ctx);
    });

    await vi.advanceTimersByTimeAsync(500);
    await shutdown;

    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(
      h.logCalls.some(
        (c) =>
          c.event === "inbound buffer dropped — bridge not connected" &&
          c.data?.reason === "flush-after-transfer" &&
          c.data?.pendingPackets === 1,
      ),
    ).toBe(true);

    // 这批已被 flush 取出、不在 groups 缓冲里，撤销去重键必须由调用点自己做：
    // 同进程重连后平台重投同一条报文，必须仍然被处理（否则既没派发也没回复就静默消失）。
    await commands.get("wechat")!.handler(undefined, ctx);
    await bot().onMessageCb(wireMsg("fresh", "f1", new Date()));
    await vi.advanceTimersByTimeAsync(500);

    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(false);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("断连时队列里未派发的 turn 也撤销去重键：媒体消息重投仍会被处理", async () => {
    // 媒体 turn 没有 turnId、从不进 journal，队列被清空后只有平台重投能救回它。
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const voice = (clientId: string) =>
      wireMsg("hi", clientId, new Date(), {
        type: "voice",
        voices: [{ text: "hi" }],
      });

    // 第一条在飞行中，第二条排在 pendingTurns 里。
    await bot().onMessageCb(voice("m1"));
    await bot().onMessageCb(voice("m2"));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    // 断连：队列被清空，去重键必须一并撤销（否则重连后的重投会被当成重复）。
    await fire(handlers, "session_shutdown", {}, ctx);

    await commands.get("wechat")!.handler(undefined, ctx);
    await bot().onMessageCb(voice("m2"));

    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(false);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("断连丢弃的报文撤销去重键：同进程重连后平台重投仍会被处理", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const old = new Date(Date.now() - 5 * 60_000);

    // 一条积压消息：进归组缓冲，尚未派发。
    await bot().onMessageCb(wireMsg("old", "discard1", old));
    expect(pi.sendUserMessage).not.toHaveBeenCalled();

    // 断连：缓冲被丢弃，去重键必须一并撤销（否则下面那次重投会被当成重复）。
    await fire(handlers, "session_shutdown", {}, ctx);
    expect(
      h.logCalls.some((c) => c.event === "inbound buffer discarded on shutdown"),
    ).toBe(true);

    // 同进程重连（Disconnect → Connect），平台重投同一条报文。
    await commands.get("wechat")!.handler(undefined, ctx);
    await bot().onMessageCb(wireMsg("old", "discard1", old));
    await vi.advanceTimersByTimeAsync(500);

    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(false);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("派发进行中到达的实时消息不插队：仍排在未派发的积压条目之后", async () => {
    vi.useFakeTimers();
    vi.mocked(appendFile).mockClear();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    // 两条积压：进归组缓冲，等 300ms 空闲窗口收束。
    await onMsg(wireMsg("old-0", "q0", old()));
    await onMsg(wireMsg("old-1", "q1", old()));

    // 卡住第一条的 typing 请求：派发循环停在这里，正是「批次在途」的那个窗口。
    let releaseTyping!: () => void;
    bot().sendTyping.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseTyping = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(500);

    // 批次仍在派发中：此刻到达的实时消息必须暂存，不能立刻派发（否则回复乱序）。
    await onMsg(wireMsg("now", "q2", new Date()));
    expect(
      h.logCalls.some(
        (c) => c.event === "dispatch deferred — group batch in flight",
      ),
    ).toBe(true);

    releaseTyping();
    await vi.advanceTimersByTimeAsync(500);

    // journal 的准入顺序即回复顺序：积压在先，实时消息最后。
    const admittedOrder = vi
      .mocked(appendFile)
      .mock.calls.filter((c) => String(c[0]).endsWith("wechat-journal.jsonl"))
      .map((c) => JSON.parse(String(c[1])))
      .filter((entry) => entry?.kind === "admitted" && !entry.buffered)
      .map((entry) => String(entry.text).slice(0, 5));
    expect(admittedOrder).toEqual(["old-0", "old-1", "now"]);
  });

  it("断开后不让旧批次跨入新连接，并等待在途下载退出", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const oldBot = bot();
    let finishDownload!: () => void;
    oldBot.download = vi.fn(() => new Promise<void>((resolve) => { finishDownload = resolve; }));
    await oldBot.onMessageCb(wireMsg("[image]", "old-image", old(), { type: "image" }));
    await vi.advanceTimersByTimeAsync(350);
    const shutdown = fire(handlers, "session_shutdown", {}, ctx);
    const reconnect = commands.get("wechat")!.handler(undefined, ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.bots).toHaveLength(1);
    finishDownload();
    await Promise.all([shutdown, reconnect]);
    expect(h.bots).toHaveLength(2);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("批次在途时归组定时器再次到期不会插进第二批（重入保护）", async () => {
    vi.useFakeTimers();
    vi.mocked(appendFile).mockClear();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const onMsg = bot().onMessageCb;

    await onMsg(wireMsg("b-0", "r0", old()));
    await onMsg(wireMsg("b-1", "r1", old()));

    let releaseTyping!: () => void;
    bot().sendTyping.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseTyping = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(500); // 批次开始派发，卡在第一条

    // 批次在途时又来一条积压：它的窗口到期会触发第二轮 flush（若不拦，会插到 b-1 前面）。
    await onMsg(wireMsg("b-2", "r2", old()));
    await vi.advanceTimersByTimeAsync(500);

    releaseTyping();
    await vi.advanceTimersByTimeAsync(1000);

    const admittedOrder = vi
      .mocked(appendFile)
      .mock.calls.filter((c) => String(c[0]).endsWith("wechat-journal.jsonl"))
      .map((c) => JSON.parse(String(c[1])))
      .filter((entry) => entry?.kind === "admitted" && !entry.buffered)
      .map((entry) => String(entry.text).slice(0, 3));
    expect(admittedOrder).toEqual(["b-0", "b-1", "b-2"]);
  });
});

describe("SDK 会话恢复", () => {
  it.each(["cleanup pending", "cleanup complete", "disconnect"])("恢复前到达的报文：%s", async (state) => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    const b = bot();
    const emit = (name: string) => b.on.mock.calls.find(([event]: [string]) => event === name)![1]();
    let release!: () => void;
    let entered!: () => void;
    const typingEntered = new Promise<void>((resolve) => { entered = resolve; });
    b.sendTyping.mockImplementationOnce(() => {
      entered();
      return new Promise<void>((resolve) => { release = resolve; });
    });
    const old = b.onMessageCb(wireMsg("old", "old-session", new Date()));
    await typingEntered;
    emit("session:expired");
    try {
      if (state !== "cleanup pending") {
        release();
        await old;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const incoming = b.onMessageCb(wireMsg("during recovery", "during-recovery", new Date()));
      if (state === "disconnect") {
        await fire(handlers, "session_shutdown", {}, ctx);
        await incoming;
        expect(pi.sendUserMessage).not.toHaveBeenCalled();
        expect(h.logCalls.some((c) => c.event === "message dropped — bridge not connected")).toBe(true);
      } else {
        // 和旧会话清理是否完成无关，报文都得等到恢复后再准入。
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(pi.sendUserMessage).not.toHaveBeenCalled();
        emit("session:restored");
        release();
        await Promise.all([old, incoming]);
        expect(pi.sendUserMessage).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining("during recovery"), { deliverAs: "followUp" },
        );
      }
    } finally {
      release();
      await old;
    }
  });
});

describe("单例锁（ADR-0017）", () => {
  it("同一进程的第二个扩展实例不创建传输", async () => {
    const first = makeFakePi();
    const second = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(first.pi, first.commands, ctx);
    await connect(second.pi, second.commands, ctx);
    expect(h.bots).toHaveLength(1);
    await fire(first.handlers, "session_shutdown", {}, ctx);
    await second.commands.get("wechat")!.handler(undefined, ctx);
    expect(h.bots).toHaveLength(2);
  });

  it("SDK 的 start 尚未收尾时保持关停状态和单例锁", async () => {
    const { rename, unlink } = await import("node:fs/promises");
    vi.mocked(unlink).mockClear();
    let lock = "";
    const originalRead = vi.mocked(readFile).getMockImplementation()!;
    vi.mocked(readFile).mockImplementation((async (path: string) => {
      if (String(path).endsWith(".lock") && lock) return lock;
      return (originalRead as (path: string) => Promise<unknown>)(path);
    }) as never);
    vi.mocked(rename).mockImplementationOnce(async (source) => {
      lock = String(vi.mocked(writeFile).mock.calls.find(([path]) => path === source)?.[1] ?? "");
    });
    let finishSdk!: () => void;
    h.onStart = () => new Promise<void>((resolve) => { finishSdk = resolve; });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    ctx.ui.select.mockResolvedValue("Disconnect");
    const stopping = commands.get("wechat")!.handler(undefined, ctx);
    await Promise.resolve();
    try {
      expect(bot().stop).toHaveBeenCalled();
      expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("wechat", "wechat stopping");
      expect(vi.mocked(unlink).mock.calls.some(([path]) => String(path).endsWith(".lock"))).toBe(false);
    } finally {
      finishSdk();
      await stopping;
    }
    expect(vi.mocked(unlink).mock.calls.some(([path]) => String(path).endsWith(".lock"))).toBe(true);
  });

  it("锁被别的进程持有 → 拒绝连接并提示锁文件路径", async () => {
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith(".lock")) {
        return JSON.stringify({
          version: 1,
          pid: process.ppid,
          birthId: null,
          startedAt: "2026-08-24T00:00:00.000Z",
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    expect(h.bots).toHaveLength(0);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("锁文件"),
      "error",
    );
    expect(h.logCalls.some((c) => c.event === "bridge lock refused")).toBe(true);
  });
});

describe("来源判定按 claim 而非文本（ADR-0016）", () => {
  it("本地输入即使以 [wechat] 开头也不加 system prompt 后缀", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await fire(handlers, "input", { source: "interactive", text: "[wechat] 粘的" }, ctx);
    const beforeStart = handlers.get("before_agent_start")![0]!;
    const result = await beforeStart(
      { prompt: "[wechat] 粘的", systemPrompt: "S" },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("派发重试窗口内的本地输入不被误判成渠道输入（claim 在重试前就撤）", async () => {
    vi.useFakeTimers();
    // /status 默认关闭，面板里打开后才会执行（adr/0007）——用它读回当前 run 归属。
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechatbot.json")
        ? JSON.stringify({ commands: { status: "on", help: "on" } })
        : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    );
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // 配置在 session_start 才载入

    // 第一次 sendUserMessage 失败：桥进入 sleep 后重试，这期间 claim 必须已经撤掉。
    pi.sendUserMessage.mockImplementationOnce(() => {
      throw new Error("busy");
    });
    // 不能 await onMsg：它要等重试跑完才 resolve，而重试在等定时器。
    const inflight = bot().onMessageCb(wireMsg("hello", "claim1", new Date()));
    await vi.advanceTimersByTimeAsync(1); // 让第一次 attempt 抛出、进入重试 sleep

    // 重试等待期间本地用户在 TUI 里敲了一行：它消费到的必须是「没有 claim」的状态。
    await fire(handlers, "input", { source: "interactive", text: "本地" }, ctx);
    await bot().onMessageCb(makeMsg("/status"));
    expect(replyTexts().join("\n")).toContain("Origin: local-input");
    await vi.advanceTimersByTimeAsync(2_000);
    await inflight;
  });

  it("run 结束后残留的 claim 归零：随后的一次本地输入不被判成渠道输入（adr/0016）", async () => {
    // pi.sendUserMessage 是发后不管：prompt 内部失败（compaction 进行中 / 无模型）时
    // 既不会让派发侧 await 抛，也不会发出 input 事件核销 claim。这里用「永不发 input
    // 事件」的替身复现这个残留，再由 agent_settled 收口。
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechatbot.json")
        ? JSON.stringify({ commands: { status: "on", help: "on" } })
        : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    );
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // 配置在 session_start 才载入

    await bot().onMessageCb(wireMsg("hello", "claim2", new Date()));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1); // claim 已打入、未核销

    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);

    // 紧接着本地用户在 TUI 里敲了一行：它消费到的必须是「没有 claim」的状态。
    await fire(handlers, "input", { source: "interactive", text: "本地" }, ctx);

    await bot().onMessageCb(makeMsg("/status"));
    expect(replyTexts().join("\n")).toContain("Origin: local-input");
  });

  it("pi 本地繁忙期间仅排队，空闲后才提交微信 turn", async () => {
    vi.useFakeTimers();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx({ isIdle: vi.fn(() => false) });
    await connect(pi, commands, ctx);
    await bot().onMessageCb(makeMsg("remote"));
    await vi.advanceTimersByTimeAsync(400);
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    ctx.isIdle.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(pi.sendUserMessage).toHaveBeenCalledOnce();
  });

  it.each(["interactive input", "settlement", "timeout"])("未确认派发经 %s 结束时只回一次失败，不回传本地回复", async (end) => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    pi.sendUserMessage.mockImplementationOnce(() => {});
    const remote = wireMsg("remote", "rejected", new Date());
    await bot().onMessageCb(remote);
    bot().reply.mockClear();
    if (end === "interactive input") {
      await fire(handlers, "input", { source: "interactive", text: "[wechat] local" }, ctx);
      expect(await handlers.get("before_agent_start")![0]!({ prompt: "[wechat] local", systemPrompt: "S" }, ctx)).toBeUndefined();
    }
    if (end === "timeout") await vi.advanceTimersByTimeAsync(6_000);
    await fire(handlers, "agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "local reply" }] }] }, ctx);
    await fire(handlers, "agent_settled", {}, ctx);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(bot().reply.mock.calls).toEqual([[remote, expect.stringContaining("[bridge] 消息处理失败")]]);
  });

  it.each([true, false])("匹配 input 后等待启动前压缩（pi 报空闲：%s）", async (isIdle) => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    pi.sendUserMessage.mockImplementationOnce(() => {});
    const remote = wireMsg("slow preflight", "slow-preflight", new Date());
    await bot().onMessageCb(remote);
    const text = pi.sendUserMessage.mock.calls[0]![0];
    await fire(handlers, "input", { source: "extension", text }, ctx);
    ctx.isIdle.mockReturnValue(isIdle);
    await fire(handlers, "session_before_compact", { reason: "threshold", signal: new AbortController().signal }, ctx);
    bot().reply.mockClear();
    await vi.advanceTimersByTimeAsync(6_000);
    await fire(handlers, "session_compact", {}, ctx);
    const result = await handlers.get("before_agent_start")![0]!({ prompt: text, systemPrompt: "S" }, ctx);
    expect(result?.systemPrompt).toContain("came from WeChat");
    await fire(handlers, "agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "remote reply" }] }] }, ctx);
    await fire(handlers, "agent_settled", {}, ctx);
    expect(bot().reply.mock.calls).toEqual([[remote, "remote reply"]]);
  });

  it("匹配 input 后若 pi 仍空闲且没有开始，仍回报失败", async () => {
    vi.useFakeTimers();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    pi.sendUserMessage.mockImplementationOnce(() => {});
    const remote = wireMsg("no model", "preflight-failed", new Date());
    await bot().onMessageCb(remote);
    await fire(handlers, "input", { source: "extension", text: pi.sendUserMessage.mock.calls[0]![0] }, ctx);
    bot().reply.mockClear();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(bot().reply.mock.calls).toEqual([[remote, expect.stringContaining("[bridge] 消息处理失败")]]);
  });

  it("已核销的微信 claim 附加渠道提示", async () => {
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    pi.sendUserMessage.mockImplementationOnce(() => {});
    await bot().onMessageCb(makeMsg("hi"));
    const text = pi.sendUserMessage.mock.calls[0]![0];
    await fire(handlers, "input", { source: "extension", text }, ctx);

    const beforeStart = handlers.get("before_agent_start")![0]!;
    const result = await beforeStart({ prompt: text, systemPrompt: "S" }, ctx);
    expect(result.systemPrompt).toContain("came from WeChat");
  });

  it("/status 展示当前 run 归属", async () => {
    // /status 默认关闭，面板里打开后才会执行（adr/0007）。
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechatbot.json")
        ? JSON.stringify({ commands: { status: "on", help: "on" } })
        : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    );
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // 配置在 session_start 才载入
    await fire(handlers, "input", { source: "interactive" }, ctx);
    await bot().onMessageCb(makeMsg("/status"));
    expect(replyTexts().join("\n")).toContain("Origin: local-input");
  });
});

// ── 去重落盘的覆盖范围（ADR-0015 回归）────────────────────────────────
// 三条都不进 journal 或有独立的回放来源，落盘点必须显式覆盖，否则「崩溃/重登后不重复回复」
// 只在最省事的那条路径上成立。

describe("去重落盘覆盖媒体 / 命令 / 回放（ADR-0015）", () => {
  function seenWrites(): any[][] {
    return vi
      .mocked(appendFile)
      .mock.calls.filter((c) => String(c[0]).endsWith("wechat-seen.jsonl"));
  }

  it("媒体 turn（无 turnId、不进 journal）结算后也落去重键", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 语音带转写：buildPiContent 不下载、直接给文本，但 type !== "text"，所以不写 journal。
    await bot().onMessageCb(
      wireMsg("hi", "media1", new Date(), {
        type: "voice",
        voices: [{ text: "hi" }],
      }),
    );
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(seenWrites()).toHaveLength(0);

    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seenWrites()).toHaveLength(1);
    expect(String(seenWrites()[0]![1])).toContain("media1");
  });

  it("媒体 turn 回复发送失败时不落盘，留给平台重投", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, handlers, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    // 欢迎语也走 reply：一律失败才能保证「回复没送到」这条路径被真正触发。
    bot().reply.mockRejectedValue(new Error("send failed"));

    await bot().onMessageCb(
      wireMsg("hi", "media2", new Date(), {
        type: "voice",
        voices: [{ text: "hi" }],
      }),
    );
    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(seenWrites()).toHaveLength(0);
    await bot().onMessageCb(wireMsg("hi", "media2", new Date(), {
      type: "voice", voices: [{ text: "hi" }],
    }));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it("skill / prompt 命令：turn 派发前不落盘，结算后才落盘", async () => {
    vi.mocked(appendFile).mockClear();
    const { pi, handlers, commands } = makeFakePi();
    // 让 /skill:demo 被认成插件命令（source !== "extension" → 展开成普通 turn）。
    pi.getCommands.mockImplementation(() => [
      { name: "wechat", description: "", source: "extension", sourceInfo: { path: "/x/src/index.ts" } },
      { name: "skill:demo", description: "", source: "skill" },
    ]);
    // 穿透命令默认关闭（adr/0007）：面板里打开 skill:demo 才会真的展开成 turn。
    vi.mocked(readFile).mockImplementation(async (path: any) =>
      String(path).endsWith("wechatbot.json")
        ? JSON.stringify({ commands: { "skill:demo": "on" } })
        : Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    );
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx); // pluginSources 在 session_start 载入
    const onMsg = bot().onMessageCb;

    // 先占住 in-flight，让后续命令只能排队（模拟「命令压在队列里时崩溃」）。
    await onMsg(wireMsg("first", "c0", new Date()));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);

    await onMsg(wireMsg("/skill:demo", "skill1", new Date()));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 还没派发 → 绝不能落盘（提前落盘会让崩溃后平台重投被误判成重复）。
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      seenWrites().some((c) => String(c[1]).includes("skill1")),
    ).toBe(false);

    // 结算第一条 turn → 落它的键，并把排队的 skill turn 派发出去。
    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      seenWrites().some((c) => String(c[1]).includes("c0")),
    ).toBe(true);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(
      seenWrites().some((c) => String(c[1]).includes("skill1")),
    ).toBe(false); // 已派发、尚未结算 → 仍不落盘

    // skill turn 结算后才落盘。
    await fire(
      handlers,
      "agent_end",
      { messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] },
      ctx,
    );
    await fire(handlers, "agent_settled", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      seenWrites().some((c) => String(c[1]).includes("skill1")),
    ).toBe(true);
  });

  it("重连从持久暂存恢复拆包，不依赖平台重投", async () => {
    vi.useFakeTimers();
    vi.mocked(appendFile).mockClear();
    const first = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(first.pi, first.commands, ctx);
    const now = Date.now();
    await bot().onMessageCb(wireMsg("h".repeat(4500), "head", new Date(now)));
    await bot().onMessageCb(wireMsg("TAIL", "tail", new Date(now + 100)));
    const saved = vi.mocked(appendFile).mock.calls.filter(([path]) => String(path).endsWith("wechat-journal.jsonl"))
      .map(([, line]) => String(line)).join("");
    expect(first.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(saved).toContain('"buffered":true');
    await fire(first.handlers, "session_shutdown", {}, ctx);
    vi.mocked(readFile).mockImplementation(async (path) => String(path).endsWith("wechat-journal.jsonl") ? saved : ENOENT());
    const second = makeFakePi();
    await connect(second.pi, second.commands, ctx);
    await vi.advanceTimersByTimeAsync(500);
    expect(second.pi.sendUserMessage).toHaveBeenCalledOnce();
    expect(second.pi.sendUserMessage.mock.calls[0][0]).toContain(`${"h".repeat(4500)}TAIL`);
  });

  it("回放沿用 journal 里存的报文身份：同一次重连里的平台重投被丢弃", async () => {
    vi.mocked(appendFile).mockClear();
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-journal.jsonl")) {
        return (
          JSON.stringify({
            kind: "admitted",
            turnId: "t1",
            userId: "user1",
            text: "replayed hello",
            type: "text",
            contextToken: "ct",
            timestamp: "",
            clientIds: ["replayed1"],
            cwd: "/proj",
            sessionPath: "/sessions/current.jsonl",
          }) + "\n"
        );
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1); // 回放派发

    // 平台在同一次重连里重投同一条报文（去重键来自 journal，不是 raw）。
    await bot().onMessageCb(wireMsg("replayed hello", "replayed1", new Date()));
    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(true);

    vi.mocked(readFile).mockImplementation(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
  });

  it("去重键在启动轮询前就位：首轮 poll 投回的重投报文不会与回放各回一条（adr/0015）", async () => {
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("wechat-journal.jsonl")) {
        return (
          JSON.stringify({
            kind: "admitted",
            turnId: "t1",
            userId: "user1",
            text: "replayed hello",
            type: "text",
            contextToken: "ct",
            timestamp: "",
            clientIds: ["replayed1"],
            cwd: "/proj",
            sessionPath: "/sessions/current.jsonl",
          }) + "\n"
        );
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    // bot.start() 一进轮询就把那条报文重投回来。若去重键要等回放循环才记住，
    // 这条会走正常派发，与随后回放的同一个 turn 撞成两条回复。
    h.onStart = async () => {
      await bot().onMessageCb(wireMsg("replayed hello", "replayed1", new Date()));
    };

    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    expect(pi.sendUserMessage).toHaveBeenCalledTimes(1); // 只有回放那一次
    expect(
      h.logCalls.some((c) => c.event === "message dropped — duplicate"),
    ).toBe(true);

    vi.mocked(readFile).mockImplementation(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
  });
});

// ── 微信会话导航（ADR-0018 / 0019 / 0020 / 0021）────────────────────────

const CURRENT = "/sessions/current.jsonl";
const OTHER = "/sessions/other.jsonl";

function rosterFile(
  sessions: Array<{ path: string; at?: number; count?: number }>,
  extra: Partial<{ enabled: boolean; archived: string[]; pendingDestination: boolean }> = {},
) {
  return JSON.stringify({
    version: 1,
    workspaces: {
      "/proj": {
        enabled: extra.enabled ?? true,
        sessions: sessions.map((s) => ({
          path: s.path,
          label: s.path,
          lastVisitedAt: s.at ?? 0,
          messageCount: s.count ?? 0,
        })),
        archived: extra.archived ?? [],
        pendingDestination: extra.pendingDestination ?? false,
      },
    },
  });
}

function mockFiles(files: Record<string, string>): void {
  vi.mocked(readFile).mockImplementation(async (path: any) => {
    const p = String(path);
    for (const [suffix, content] of Object.entries(files)) {
      if (p.endsWith(suffix)) return content;
    }
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  });
}

/**
 * 只让名单文件的写盘失败（其它落盘照常）。
 * 不用 `mockRejectedValueOnce`：配对写配置、去重落盘都会先消耗掉那一次注入。
 */
function failRosterWrites(): void {
  vi.mocked(writeFile).mockImplementation(async (path: any) => {
    if (String(path).includes("wechat-roster.json.")) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
  });
}

/** 当前会话路径可变的 ctx：模拟 /new 或切换后 pi 换了会话文件。 */
function navigableCtx(initial = CURRENT): { ctx: any; setPath: (p: string) => void } {
  let path = initial;
  const ctx = makeFakeCtx();
  ctx.sessionManager.getSessionFile = vi.fn(() => path);
  return { ctx, setPath: (p: string) => { path = p; } };
}

describe("微信可恢复名单与 /new（ADR-0018）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("满额且当前在名单内：/new 拒绝并提示先 /archive", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 5 },
        { path: "/s/2" },
        { path: "/s/3" },
        { path: "/s/4" },
        { path: "/s/5" },
      ]),
    });
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("名单已满") && t.includes("/archive"))).toBe(true);
  });

  it("满额且当前不在名单内：提示先 /resume 切入名单内会话", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: "/s/1" },
        { path: "/s/2" },
        { path: "/s/3" },
        { path: "/s/4" },
        { path: "/s/5" },
      ]),
    });
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));

    expect(commandCtx.newSession).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("/resume") && t.includes("/archive"))).toBe(true);
  });

  it("/new 成功后新会话占一个名额，旧会话仍在名单里", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 5 }]) });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands();
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);

    // 替换完成：pi 打开新的会话文件，桥重连后记账。
    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    // 名单两项都还在：旧会话保留恢复资格（回执不再声称「已归档」）。
    const status = [];
    status.push(...replyTexts());
    expect(status.some((t) => t.includes("New session started") && t.includes("/resume"))).toBe(true);
  });

  it("回执不再把旧会话描述成「已归档」", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT }]) });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/new"));
    await flushCommands();
    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    expect(replyTexts().some((t) => /archived/i.test(t))).toBe(false);
  });
});

describe("/resume 与真实切入（ADR-0018 / 0020 / 0021）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("列表按最近访问近→远编号，带时间与条数并标注当前", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200, count: 4 },
        { path: OTHER, at: 300, count: 9 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));

    const menu = replyTexts().find((t) => t.includes("可恢复的会话"))!;
    const lines = menu.split("\n");
    // 序号真的送到了微信：mock 的 stripMarkdown 是真实现，桥再交给它清洗就会丢编号。
    expect(lines[1].startsWith("1. ")).toBe(true);
    expect(lines[1]).toContain("other"); // 最近访问更近（无会话名时用文件名）
    expect(lines[1]).toContain("9 条记录");
    expect(lines[2]).toContain("2. current（当前）");
    expect(menu).not.toContain("轮对话");
  });

  it("数字命中即切入：switchSession 收到发列表时的目标，重连后先发分隔提示", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1")); // 1 = OTHER（最近访问更近）
    await flushCommands();

    expect(commandCtx.switchSession).toHaveBeenCalledWith(OTHER);
    // 微信侧选项本身不产生 Turn。
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    const separator = replyTexts().find((t) => t.startsWith("=== 会话已切换 ==="))!;
    expect(separator).toContain("other");
  });

  it("分隔提示带上目标会话最近一问一答（Q / FINAL A）", async () => {
    const targetSession = [
      JSON.stringify({ type: "session", version: 3, id: "other" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              // 现场真实形态：桥前缀 + 时间行 + 用户正文 + org 扩展追加的简报块。
              text:
                "[wechat] [2026-11-25 17:58:02 +08:00] 美股现在适合加仓吗\n\n" +
                "[org] wechat-team · 我：负责人 wechatbot\n在岗（2/3）：wechatbot 空闲（我）",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "**先看估值**与仓位，再加" }] },
      }),
    ].join("\n");
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "other.jsonl": targetSession,
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    const separator = replyTexts().find((t) => t.startsWith("=== 会话已切换 ==="))!;
    const lines = separator.split("\n");
    expect(lines[0]).toBe("=== 会话已切换 ===");
    expect(lines[1]).toContain("other");
    // 桥注入的前缀与插件追加的简报块都不带给用户看。
    expect(lines[2]).toBe("Q: 美股现在适合加仓吗");
    // 问与答之间空一行。
    expect(lines[3]).toBe("");
    // 回执是模型写的：与正文一样过 stripMarkdown，`**` 不露给用户。
    expect(lines[4]).toBe("FINAL A: 先看估值与仓位，再加");
  });

  it("目标会话没有可读历史：分隔提示照发，不编造回执", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    const separator = replyTexts().find((t) => t.startsWith("=== 会话已切换 ==="))!;
    expect(separator.split("\n").some((l) => l.startsWith("Q:"))).toBe(false);
    expect(separator.split("\n").some((l) => l.startsWith("FINAL A:"))).toBe(false);
  });

  it("选中当前会话只回执，不触发切换", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));

    expect(commandCtx.switchSession).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("已经在当前会话"))).toBe(true);
  });

  it("选项外的输入结束选择并照常走对话路由（含越界纯数字）", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("9")); // 名单只有 1 项：9 不是有效选项

    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(1);
  });

  it("切换受理后的正文先等着：分隔提示送达后才派发", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();

    const turns = () =>
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp");
    await bot().onMessageCb(makeMsg("切换途中说的话"));
    expect(turns()).toHaveLength(0); // 不落给旧会话

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    expect(replyTexts().some((t) => t.startsWith("=== 会话已切换 ==="))).toBe(true);
    expect(turns()).toHaveLength(1); // 分隔提示之后才放行
    expect(
      h.logCalls.some((c) => c.event === "message held until session switch completes"),
    ).toBe(true);
  });

  it("切换被取消：提示未发送，等待中的正文不派发", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    let releaseSwitch: (() => void) | undefined;
    commandCtx.switchSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSwitch = () => resolve({ cancelled: true });
        }),
    );
    const { ctx } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await bot().onMessageCb(makeMsg("取消期间说的话")); // 切换还没返回：先等着
    releaseSwitch!();
    await flushCommands();

    expect(replyTexts().some((t) => t.includes("会话切换已取消"))).toBe(true);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);

    // 取消后不再有待发通知：session_start 不重连、不补发分隔。
    const botsBefore = h.bots.length;
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);
    // 没有待发通知就不会重连；本用例也没有凭证，自动连接不会启动。
    expect(h.bots.length).toBe(botsBefore);
    expect(replyTexts().some((t) => t.startsWith("=== 会话已切换 ==="))).toBe(false);
  });

  it("处理超过 2 秒只提示一次等待，不重发", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    installFakeConfirmGate();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    // handler 不执行：模拟「切换还没完成」。
    vi.mocked(pi.sendUserMessage).mockImplementation(() => {});
    vi.useFakeTimers();

    const sent = bot().onMessageCb(makeMsg("/resume"));
    await vi.advanceTimersByTimeAsync(0);
    await sent;
    const picked = bot().onMessageCb(makeMsg("1"));
    await vi.advanceTimersByTimeAsync(0);
    await picked;

    await vi.advanceTimersByTimeAsync(2_100);
    await vi.advanceTimersByTimeAsync(5_000);

    const waits = replyTexts().filter((t) => t.includes("正在处理，空闲后自动切换"));
    expect(waits).toHaveLength(1);
    vi.useRealTimers();
  });
});

describe("/archive 与归档后去向（ADR-0018 / 0020）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("0 取消：名单不变，不进入去向选择", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));
    expect(replyTexts().some((t) => t.includes("不能再从微信选回"))).toBe(true);
    await bot().onMessageCb(makeMsg("0"));

    expect(replyTexts().some((t) => t.includes("已取消"))).toBe(true);
    expect(replyTexts().some((t) => t.includes("接下来去哪"))).toBe(false);
  });

  it("1 确认：当前会话退出名单，接着必须选去向（5 = 新建）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));
    await bot().onMessageCb(makeMsg("1"));

    const menu = replyTexts().find((t) => t.includes("接下来去哪"))!;
    expect(menu).toContain("1. other");
    expect(menu).toContain("5. 新建会话");

    await bot().onMessageCb(makeMsg("5"));
    await flushCommands();
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);
  });

  it("去向阶段收到选项外的输入：重发选项，不产生 Turn", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));
    await bot().onMessageCb(makeMsg("1"));
    const before = replyTexts().filter((t) => t.includes("接下来去哪")).length;

    await bot().onMessageCb(makeMsg("随便说点别的"));
    expect(replyTexts().filter((t) => t.includes("接下来去哪")).length).toBe(before + 1);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);
  });

  it("当前会话不在名单：说明没有名额可释放，不进入去向", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: OTHER, at: 300 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));

    expect(replyTexts().some((t) => t.includes("没有名额可释放"))).toBe(true);
    expect(replyTexts().some((t) => t.includes("接下来去哪"))).toBe(false);
  });

  it("归档已生效但去向未定：重连后先发最新选项，旧编号不生效", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile(
        [{ path: OTHER, at: 300 }],
        { archived: [CURRENT], pendingDestination: true },
      ),
    });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    await fire(handlers, "session_start", {}, ctx);

    await bot().onMessageCb(makeMsg("hello"));
    expect(replyTexts().some((t) => t.includes("接下来去哪"))).toBe(true);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);

    await bot().onMessageCb(makeMsg("5"));
    await flushCommands();
    expect(commandCtx.newSession).toHaveBeenCalledTimes(1);
  });
});

describe("回放的会话归属（ADR-0021）", () => {
  it("旧会话的未结算轮次不会派发给切换后的会话", async () => {
    mockFiles({
      "wechat-journal.jsonl":
        JSON.stringify({
          kind: "admitted",
          turnId: "t-old",
          userId: "user1",
          text: "old session hello",
          type: "text",
          contextToken: "ct",
          timestamp: "",
          cwd: "/proj",
          sessionPath: OTHER,
        }) + "\n",
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx(); // 当前是 CURRENT，不是 OTHER
    await connect(pi, commands, ctx);

    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);
    expect(
      h.logCalls.some((c) => c.event === "journal entry skipped — session ownership not proven"),
    ).toBe(true);
  });
});

describe("按工作目录自动连接（ADR-0019）", () => {
  it("启用目录且已有凭证：session_start 自动连接，无需再输 /wechat", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT }]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);
    expect(h.bots.length).toBe(0);

    await fire(handlers, "session_start", {}, ctx);
    expect(h.bots.length).toBe(1);
    expect(h.logCalls.some((c) => c.event === "auto-connect enabled workspace")).toBe(true);
  });

  it("未启用目录不自动连接", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT }], { enabled: false }),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);

    await fire(handlers, "session_start", {}, ctx);
    expect(h.bots.length).toBe(0);
  });

  it("启用目录但凭证缺失：不自动连接、不弹扫码", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT }]) });
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);

    await fire(handlers, "session_start", {}, ctx);
    expect(h.bots.length).toBe(0);
    expect(h.logCalls.some((c) => c.event === "auto-connect skipped — no usable stored credentials")).toBe(true);
  });

  it("凭证文件读不动（非 ENOENT）：同样不自动连接，但留下真实原因而不是「没凭证」", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT }]) });
    const base = vi.mocked(readFile).getMockImplementation()!;
    vi.mocked(readFile).mockImplementation(async (path: any) => {
      if (String(path).endsWith("credentials.json")) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return base(path);
    });
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);

    await fire(handlers, "session_start", {}, ctx);

    expect(h.bots.length).toBe(0);
    expect(h.logCalls.some((c) => c.event === "auto-connect credentials probe failed")).toBe(true);
  });
});

describe("会话替换审查回归", () => {
  function holdReplaceResult() {
    let resolve!: (value: { cancelled: boolean }) => void;
    const promise = new Promise<{ cancelled: boolean }>((done) => { resolve = done; });
    return { promise, resolve };
  }
  it.each([false, true])("/new 等待终端时暂存正文（取消=%s）", async (cancelled) => {
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    const result = holdReplaceResult();
    commandCtx.newSession.mockReturnValue(result.promise);
    await connect(pi, commands, ctx);
    await bot().onMessageCb(makeMsg("/new"));
    await fire(handlers, "ui_prompt_start", { kind: "confirm" }, ctx);
    await bot().onMessageCb(makeMsg("等待中的新会话正文"));
    const delivered = () => pi.sendUserMessage.mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp");
    expect(delivered()).toHaveLength(0);
    await fire(handlers, "ui_prompt_end", { kind: "confirm" }, ctx);
    result.resolve({ cancelled });
    await flushCommands();
    if (cancelled) {
      expect(replyTexts().some((text) => text.includes("please resend them"))).toBe(true);
      expect(delivered()).toHaveLength(0);
    } else {
      await fire(handlers, "session_shutdown", {}, ctx);
      setPath(OTHER);
      await fire(handlers, "session_start", {}, ctx);
      expect(replyTexts().some((text) => text.includes("New session started"))).toBe(true);
      expect(delivered()).toHaveLength(1);
      expect(delivered()[0][0]).toContain("等待中的新会话正文");
    }
  });

  it("确认框回执失败时保留两秒备用提醒", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }, { path: OTHER, at: 300 }]) });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx } = navigableCtx();
    const result = holdReplaceResult();
    commandCtx.switchSession.mockReturnValue(result.promise);
    await connect(pi, commands, ctx);
    vi.useFakeTimers();
    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(commandCtx.switchSession).toHaveBeenCalledWith(OTHER);
    bot().reply.mockRejectedValueOnce(new Error("temporary send failure"));
    await fire(handlers, "ui_prompt_start", { kind: "confirm" }, ctx);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(replyTexts().filter((text) => text.includes("waiting on a TUI prompt"))).toHaveLength(2);
    expect(h.logCalls.some((call) => call.event === "tui prompt notice failed")).toBe(true);
    result.resolve({ cancelled: true });
    await flushCommands();
  });

  it("恢复目标目录不存在时回执失败而不打开 Pi 宿主选择器", async () => {
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }, { path: OTHER, at: 300 }]) });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx } = navigableCtx();
    await connect(pi, commands, ctx);
    await bot().onMessageCb(makeMsg("/resume"));
    vi.mocked(stat).mockRejectedValueOnce(new Error("ENOENT: /proj"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();
    expect(commandCtx.switchSession).not.toHaveBeenCalled();
    expect(replyTexts().some((text) => text.includes("ENOENT: /proj"))).toBe(true);
  });
});

describe("切换边界的额外分支（ADR-0021）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("pi 忙时不立即切换：空闲后才把替换交给内部命令", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands, commandCtx } = makeFakePi();
    const { ctx } = navigableCtx();
    ctx.isIdle = vi.fn(() => false);
    await connect(pi, commands, ctx);
    vi.useFakeTimers();

    const menu = bot().onMessageCb(makeMsg("/resume"));
    await vi.advanceTimersByTimeAsync(0);
    await menu;
    const picked = bot().onMessageCb(makeMsg("1"));
    await vi.advanceTimersByTimeAsync(2_100);
    await picked;

    // 忙：先受理、先等，不派发内部命令。
    expect(commandCtx.switchSession).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("正在处理，空闲后自动切换"))).toBe(true);

    ctx.isIdle = vi.fn(() => true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commandCtx.switchSession).toHaveBeenCalledWith(OTHER);
    vi.useRealTimers();
  });

  it("分隔提示发送失败：不放行等待中的正文，并说明实际已切换", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await bot().onMessageCb(makeMsg("等待中的话"));
    await flushCommands();

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    h.failSeparator = true;
    vi.useFakeTimers();
    const starting = fire(handlers, "session_start", {}, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    vi.useRealTimers();

    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);
    expect(h.logCalls.some((c) => c.event === "switch separator not delivered")).toBe(true);
    expect(h.logCalls.some((c) => c.event === "held messages dropped")).toBe(true);
  });

  it("分隔提示重试耗尽后的补发通知也带 Q / FINAL A 回执", async () => {
    const targetSession = [
      JSON.stringify({ type: "session", version: 3, id: "other" }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "[wechat] 上次聊到哪了" }] },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "聊到调仓节奏" }] },
      }),
    ].join("\n");
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
      "other.jsonl": targetSession,
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await bot().onMessageCb(makeMsg("等待中的话"));
    await flushCommands();

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    // 分隔提示的 3 次尝试全部失败 → 走补发分支；补发那条要能发出去。
    const SWITCH_NOTICE_ATTEMPTS = 3;
    h.failSeparatorTimes = SWITCH_NOTICE_ATTEMPTS;
    vi.useFakeTimers();
    const starting = fire(handlers, "session_start", {}, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    await starting;
    vi.useRealTimers();

    const fallback = replyTexts().find((t) => t.includes("切换提示没能送达"))!;
    expect(fallback).toBeTruthy();
    // 补发同样带上下文回执：用户重发之前至少看得到上次聊到哪。
    const lines = fallback.split("\n");
    expect(lines[0]).toBe("=== 会话已切换 ===");
    expect(lines[2]).toBe("Q: 上次聊到哪了");
    expect(lines[3]).toBe("");
    expect(lines[4]).toBe("FINAL A: 聊到调仓节奏");
  });
});

/** /history 用的会话元数据（pi SessionInfo 口径：allMessagesText 只含 user/assistant 文本）。 */
function sessionInfo(
  path: string,
  text: string,
  over: Partial<{ name: string; messageCount: number; modifiedAt: number }> = {},
) {
  const modifiedAt = over.modifiedAt ?? 0;
  return {
    path,
    id: `id-${path}`,
    cwd: "/proj",
    ...(over.name ? { name: over.name } : {}),
    created: new Date(0),
    modified: new Date(modifiedAt),
    messageCount: over.messageCount ?? 3,
    firstMessage: text.split("\n")[0] ?? "",
    allMessagesText: text,
  };
}

describe("/history：自然语言检索历史会话（ADR-0022）", () => {
  beforeEach(() => {
    installFakeConfirmGate();
    vi.mocked(SessionManager.list).mockResolvedValue([] as any);
  });

  afterEach(() => {
    // 反向隔离：本组有用例故意让 list() 抛错，别把拒绝状态漏给后面的用例。
    vi.mocked(SessionManager.list).mockResolvedValue([] as any);
  });

  const listSessions = (infos: any[]) =>
    vi.mocked(SessionManager.list).mockResolvedValue(infos as any);

  it("不带参数：按最近活跃列 5 个（不足就全列）", async () => {
    listSessions([
      sessionInfo("/s/old.jsonl", "旧会话", { modifiedAt: 100, messageCount: 2 }),
      sessionInfo("/s/new.jsonl", "新会话", { modifiedAt: 300, messageCount: 7 }),
    ]);
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history"));

    const menu = replyTexts().find((t) => t.includes("最近的会话"))!;
    const lines = menu.split("\n");
    expect(lines[1].startsWith("1. ")).toBe(true);
    expect(lines[1]).toContain("新会话");
    expect(lines[1]).toContain("7 条记录");
    expect(lines[2]).toContain("旧会话");
    expect(h.logCalls.some((c) => c.event === "history recent list")).toBe(true);
  });

  it("带查询：只列命中项、带片段，回数字即切入该会话", async () => {
    listSessions([
      sessionInfo("/s/card.jsonl", "聊了信用卡额度怎么调高", { name: "信用卡额度", modifiedAt: 100 }),
      sessionInfo("/s/bridge.jsonl", "修了桥接日志", { name: "桥接修复", modifiedAt: 300 }),
    ]);
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));
    const menu = replyTexts().find((t) => t.includes("历史会话检索"))!;
    expect(menu).toContain("1. 信用卡额度");
    expect(menu).not.toContain("桥接修复");
    // 命中片段另起一行，帮用户判断为什么它被搜出来。
    expect(menu.split("\n")[2]).toContain("信用卡额度");
    expect(h.logCalls.some((c) => c.event === "history search")).toBe(true);

    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();
    expect(commandCtx.switchSession).toHaveBeenCalledWith("/s/card.jsonl");
  });

  it("切到名单外会话：交接记账时纳入并挤掉最久未访问的一条，分隔提示点名被挤者", async () => {
    const target = "/s/target.jsonl";
    listSessions([
      sessionInfo(CURRENT, "当前会话正文", { name: "当前", modifiedAt: 500 }),
      sessionInfo("/s/a.jsonl", "甲会话", { name: "甲", modifiedAt: 10 }),
      sessionInfo("/s/b.jsonl", "乙会话", { name: "乙", modifiedAt: 20 }),
      sessionInfo("/s/c.jsonl", "丙会话", { name: "丙", modifiedAt: 30 }),
      sessionInfo("/s/d.jsonl", "丁会话", { name: "丁", modifiedAt: 40 }),
      sessionInfo(target, "聊过信用卡额度怎么调高", { name: "信用卡额度", modifiedAt: 60 }),
    ]);
    mockFiles({
      "wechat-roster.json": JSON.stringify({
        version: 1,
        workspaces: {
          "/proj": {
            enabled: true,
            initialized: true,
            sessions: [
              { path: CURRENT, label: "当前", lastVisitedAt: 500, messageCount: 1 },
              { path: "/s/a.jsonl", label: "甲", lastVisitedAt: 10, messageCount: 1 },
              { path: "/s/b.jsonl", label: "乙", lastVisitedAt: 20, messageCount: 1 },
              { path: "/s/c.jsonl", label: "丙", lastVisitedAt: 30, messageCount: 1 },
              { path: "/s/d.jsonl", label: "丁", lastVisitedAt: 40, messageCount: 1 },
            ],
            archived: [],
            pendingDestination: false,
          },
        },
      }),
    });
    const { pi, handlers, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));
    await bot().onMessageCb(makeMsg("1")); // 唯一命中项 = 名单外的 target
    await flushCommands();

    expect(commandCtx.switchSession).toHaveBeenCalledWith(target);

    // 交接：pi 打开目标会话，桥重连后记账（纳入 + 挤位）。
    setPath(target);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);

    const separator = replyTexts().find((t) => t.startsWith("=== 会话已切换 ==="))!;
    // 被挤掉的是最久未访问的甲；当前会话永不挤。
    expect(separator).toContain("名单已挤掉：甲");

    const rosterWrites = vi
      .mocked(writeFile)
      .mock.calls.filter((c) => String(c[0]).includes("wechat-roster.json"));
    const persisted = JSON.parse(String(rosterWrites[rosterWrites.length - 1]![1]));
    const paths = persisted.workspaces["/proj"].sessions.map((s: any) => s.path);
    expect(paths).toContain(target);
    expect(paths).not.toContain("/s/a.jsonl");
    expect(paths).toContain(CURRENT);
    expect(paths).toHaveLength(5);
  });

  it("跨工作目录的会话不进候选（pi 的 resume 会切到会话自己的目录）", async () => {
    listSessions([
      sessionInfo("/s/here.jsonl", "聊过信用卡额度", { name: "本目录的" }),
      { ...sessionInfo("/s/elsewhere.jsonl", "聊过信用卡额度", { name: "别处的" }), cwd: "/other/project" },
    ]);
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));

    const menu = replyTexts().find((t) => t.includes("历史会话检索"))!;
    expect(menu).toContain("本目录的");
    expect(menu).not.toContain("别处的");
  });

  it("头里没有 cwd 的老会话按同目录处理（不能证明来自别处）", async () => {
    listSessions([
      { ...sessionInfo("/s/legacy.jsonl", "聊过信用卡额度", { name: "老会话" }), cwd: "" },
    ]);
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));

    expect(replyTexts().some((t) => t.includes("老会话"))).toBe(true);
  });

  it("一条都没命中：不凑数，也不进入选项阶段", async () => {
    listSessions([sessionInfo("/s/card.jsonl", "信用卡额度")]);
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 完全无关的词"));
    expect(replyTexts().some((t) => t.includes("没搜到和"))).toBe(true);

    // 选项没建立：接下来的数字按普通对话处理。
    await bot().onMessageCb(makeMsg("1"));
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(1);
  });

  it("已归档的会话不进候选（不绕过 /archive）", async () => {
    listSessions([sessionInfo("/s/gone.jsonl", "信用卡额度", { name: "已归档的那个" })]);
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }], { archived: ["/s/gone.jsonl"] }),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));

    expect(replyTexts().some((t) => t.includes("已归档的那个"))).toBe(false);
    expect(replyTexts().some((t) => t.includes("没搜到和"))).toBe(true);
  });

  it("取不到会话列表：明说这次没做成，不说成没搜到", async () => {
    vi.mocked(SessionManager.list).mockRejectedValue(new Error("EACCES: permission denied"));
    mockFiles({ "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]) });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/history 信用卡额度"));

    expect(replyTexts().some((t) => t.includes("取不到会话列表"))).toBe(true);
    // 关键：不能变成「没搜到」——那会让用户以为旧对话丢了。
    expect(replyTexts().some((t) => t.includes("没搜到和"))).toBe(false);
    expect(h.logCalls.some((c) => c.event === "session list unavailable")).toBe(true);
    expect(h.logCalls.some((c) => c.event === "history menu skipped")).toBe(true);

    // 选项没建立：接下来的数字按普通对话处理。
    await bot().onMessageCb(makeMsg("1"));
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(1);
  });
});

describe("微信端 /reload（代理到 pi 的 reload）", () => {
  beforeEach(() => installFakeConfirmGate());

  const roster = () =>
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT, at: 200 }]),
    });

  it("空闲时先回执再派发内部命令，由命令 ctx 执行 reload", async () => {
    roster();
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/reload"));
    await flushCommands();

    // reload 等价于 TUI 的 /reload：走 ctx.reload()，不是把 "/reload" 当文本送给模型。
    expect(commandCtx.reload).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.some((c: any[]) => String(c[0]).startsWith("/wechat-internal-reload")),
    ).toBe(true);

    const ack = replyTexts().findIndex((t) => t.includes("正在重载扩展"));
    expect(ack).toBeGreaterThanOrEqual(0);
    // 回执必须早于 reload：reload 一开始就会收掉本次连接。
    const replyOrder = vi.mocked(bot().reply).mock.invocationCallOrder[ack];
    expect(commandCtx.reload.mock.invocationCallOrder[0]).toBeGreaterThan(replyOrder);
  });

  it("/help 把它列为原生命令，内部命令不露出", async () => {
    roster();
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/help"));

    const help = replyTexts().find((t) => t.includes("基础命令（任何时候可用）"))!;
    expect(help).toContain("/reload");
    expect(help).toContain("重载扩展");
    // 基础命令与动态技能/插件命令分段：/reload 属于前者，且动态段为空时写明。
    const dynamicStart = help.indexOf("当前项目可用的技能 / 插件命令");
    expect(dynamicStart).toBeGreaterThan(help.indexOf("/reload"));
    expect(help.slice(dynamicStart)).toContain("（当前项目没有可用的技能 / 插件命令）");
    // 内部命令对用户不可见：既不当插件命令列出，也不能被"穿透"。
    expect(help).not.toContain("wechat-internal-reload");
    expect(help).not.toContain("wechat-internal-session");
  });

  it("不进 pi 历史、不进 journal、不产生 turn", async () => {
    roster();
    vi.mocked(appendFile).mockClear();
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/reload"));
    await flushCommands();

    expect(commandCtx.reload).toHaveBeenCalledTimes(1);
    // 用户那条 "/reload" 从不交给 pi：派发出去的只有内部命令（命令 = 不是消息）。
    const sent = vi.mocked(pi.sendUserMessage).mock.calls.map((c: any[]) => String(c[0]));
    expect(sent).toContain("/wechat-internal-reload");
    expect(sent).not.toContain("/reload");
    // 没有 turn 入队，也没有 journal 准入记录。
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(0);
    const journalAdmits = vi
      .mocked(appendFile)
      .mock.calls.filter(
        (c) => String(c[0]).endsWith("wechat-journal.jsonl") && String(c[1]).includes('"kind":"admitted"'),
      );
    expect(journalAdmits).toHaveLength(0);
  });

  it("会话不在微信名单里也能重载（命令不走名单闸门）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: "/sessions/other.jsonl", at: 100 }]),
    });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx(); // 当前会话 CURRENT 不在名单里
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/reload"));
    await flushCommands();

    expect(commandCtx.reload).toHaveBeenCalledTimes(1);
    expect(replyTexts().some((t) => t.includes("不在微信可恢复名单里"))).toBe(false);
  });

  it("平台重投同一条 /reload 只重载一次（去重键先落盘）", async () => {
    roster();
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 无 client_id 的报文本就无法去重（平台没给身份），所以这里用带身份的报文。
    const first = wireMsg("/reload", "cid-reload-1", new Date());
    await bot().onMessageCb(first);
    await flushCommands();
    // 同一 client_id 的重投：必须在派发前就落盘记住，否则重载窗口里会再重载一次。
    await bot().onMessageCb(wireMsg("/reload", "cid-reload-1", new Date()));
    await flushCommands();

    expect(commandCtx.reload).toHaveBeenCalledTimes(1);
    expect(h.logCalls.some((c) => c.event === "message dropped — duplicate")).toBe(true);

    // 跨重载有效的那一半是「派发前 persist」：键已进写队列，session_shutdown 的 seen.flush()
    // 会把它落盘，重载后平台重投才会被当重复丢掉。写是队列式的（不 await），所以这里只断言
    // 它确实进了 seen 文件、且重载只发生一次；不假装能观测到 persist 与 reload 的先后。
    const seenWrites = vi
      .mocked(appendFile)
      .mock.calls.filter(
        (c) => String(c[0]).endsWith("wechat-seen.jsonl") && String(c[1]).includes("cid-reload-1"),
      );
    expect(seenWrites.length).toBeGreaterThan(0);
  });

  it("TUI 手敲内部命令不触发重载（只认刚受理的微信请求）", async () => {
    roster();
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 没有微信请求就直接执行内部命令：必须忽略，不能白给一次重载。
    await commands.get("wechat-internal-reload")!.handler("", commandCtx);

    expect(commandCtx.reload).not.toHaveBeenCalled();
    expect(commandCtx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("仅由微信桥调用"),
      "warning",
    );
  });

  it("pi 忙时拒绝：reload 不能在使用中的 agent 上执行", async () => {
    roster();
    const { pi, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    ctx.isIdle = vi.fn(() => false);
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/reload"));

    expect(commandCtx.reload).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("需要空闲后再做"))).toBe(true);
  });

  it("会话替换还没交接完成时拒绝：重载会丢掉待发通知与暂存正文", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands, commandCtx, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();
    // 此时切换已提交、等 session_start 交接。
    setPath(OTHER);
    await bot().onMessageCb(makeMsg("/reload"));

    expect(commandCtx.reload).not.toHaveBeenCalled();
    expect(replyTexts().some((t) => t.includes("还没完成"))).toBe(true);
  });
});

describe("欢迎说明只在真重连时回发（ADR-0009 / ADR-0021）", () => {
  beforeEach(() => installFakeConfirmGate());
  const isHelpText = (t: string) => t.includes("说明：") && t.includes("不活跃超时");

  it("切换交接引起的重连不重发说明，普通重连仍然重发", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await flushCommands();

    // 切换交接：重连由 /resume 引起，用户就在同一个聊天里 —— 不再发第二份说明。
    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const afterSwitch = replyTexts().length;
    await bot().onMessageCb(makeMsg("切换后第一句"));
    expect(replyTexts().slice(afterSwitch).some(isHelpText)).toBe(false);
    // 正文照常派发（不是把整条消息吞了）。
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(1);

    // 普通重连（没有切换交接）：首条消息仍然回发说明。
    await fire(handlers, "session_shutdown", {}, ctx);
    await fire(handlers, "session_start", {}, ctx);
    const afterReconnect = replyTexts().length;
    await bot().onMessageCb(makeMsg("重连后第一句"));
    expect(replyTexts().slice(afterReconnect).some(isHelpText)).toBe(true);
  });
});

describe("归档后去向阶段不让 stop 被吞（ADR-0021）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("去向阶段仍可 stop：不出重发选项，按原生命令执行", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));
    await bot().onMessageCb(makeMsg("1"));
    const menus = replyTexts().filter((t) => t.includes("接下来去哪")).length;

    await bot().onMessageCb(makeMsg("stop"));

    expect(replyTexts().filter((t) => t.includes("接下来去哪")).length).toBe(menus);
    expect(replyTexts().some((t) => t.includes("No active turn"))).toBe(true);
  });
});

describe("拿不到当前会话路径时不留空身份（ADR-0018 回归）", () => {
  it("不出空路径条目，也不因此拦下正文", async () => {
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    ctx.sessionManager.getSessionFile = vi.fn(() => undefined);
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("普通消息"));

    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp"),
    ).toHaveLength(1);
  });
});

// ── 审查修复回归（ADR-0018 / 0019 / 0020 / 0021）──────────────────────

describe("名单写盘失败时不谎报成功（ADR-0018）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("归档写盘失败：回执说明未写入，不发去向菜单", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    failRosterWrites();
    await bot().onMessageCb(makeMsg("/archive"));
    await bot().onMessageCb(makeMsg("1"));

    expect(replyTexts().some((t) => t.includes("归档没能写入磁盘"))).toBe(true);
    expect(replyTexts().some((t) => t.includes("接下来去哪"))).toBe(false);
    expect(h.logCalls.some((c) => c.event === "session archive not persisted")).toBe(true);
  });

  it("切换后记账写盘失败：不发分隔提示、不放行等待正文", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, flushCommands } = makeFakePi();
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    await bot().onMessageCb(makeMsg("等待中的话"));
    await flushCommands();

    setPath(OTHER);
    await fire(handlers, "session_shutdown", {}, ctx);
    failRosterWrites();
    await fire(handlers, "session_start", {}, ctx);

    expect(replyTexts().some((t) => t.includes("=== 会话已切换 ==="))).toBe(false);
    expect(replyTexts().some((t) => t.includes("交接未完成记账"))).toBe(true);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.some((c: any[]) => String(c[0]).includes("等待中的话")),
    ).toBe(false);
    expect(h.logCalls.some((c) => c.event === "session replace credit not persisted")).toBe(true);
    expect(
      h.logCalls.some(
        (c) => c.event === "held messages dropped" && c.data?.reason === "roster-credit-failed",
      ),
    ).toBe(true);
  });
});

describe("停止条件与重连边界（ADR-0019 / 0020 / 0021）", () => {
  beforeEach(() => installFakeConfirmGate());

  it("主动 Disconnect 撤销本目录启用状态（重启后不再自动连接）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT }]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    expect(h.bots.length).toBe(1);

    ctx.ui.select = vi.fn(async () => "Disconnect");
    vi.mocked(writeFile).mockClear();
    await commands.get("wechat")!.handler(undefined, ctx);

    const rosterWrites = vi
      .mocked(writeFile)
      .mock.calls.map((c: any[]) => String(c[1] ?? ""))
      .filter((t: string) => t.includes("workspaces"));
    expect(rosterWrites).toHaveLength(1);
    expect(rosterWrites[0]).toContain('"enabled": false');
    expect(h.logCalls.some((c) => c.event === "workspace disabled for WeChat")).toBe(true);
  });

  it("自动连接需要重新扫码：停在扫码前，不打印二维码、不误报登录失败", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([{ path: CURRENT }]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "expired" }),
    });
    h.loginNeedsQr = true;
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);

    await fire(handlers, "session_start", {}, ctx);

    expect(
      h.logCalls.some((c) => c.event === "auto-connect stopped before QR — re-authentication required"),
    ).toBe(true);
    expect(vi.mocked(qrTerminal.generate)).not.toHaveBeenCalled();
    expect(
      (ctx.ui.notify as any).mock.calls.some((c: any[]) => String(c[0]).includes("Login failed")),
    ).toBe(false);
  });

  it("重连后旧选项失效：数字不再按断线前的映射执行", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/resume"));
    await fire(handlers, "session_shutdown", {}, ctx);
    expect(h.logCalls.some((c) => c.event === "session options cleared on disconnect")).toBe(true);

    await fire(handlers, "session_start", {}, ctx);
    await bot().onMessageCb(makeMsg("1"));

    expect(commandCtx.switchSession).not.toHaveBeenCalled();
  });

  it("切换放弃（pi 一直忙）：暂存正文被丢弃，不改投后续会话", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);
    vi.useFakeTimers();

    const menu = bot().onMessageCb(makeMsg("/resume"));
    await vi.advanceTimersByTimeAsync(0);
    await menu;
    ctx.isIdle = vi.fn(() => false);
    await bot().onMessageCb(makeMsg("1"));
    await bot().onMessageCb(makeMsg("等待中的话"));
    // 等空闲上限 120 × 250ms
    await vi.advanceTimersByTimeAsync(31_000);

    expect(h.logCalls.some((c) => c.event === "session replace abandoned — pi stayed busy")).toBe(true);
    expect(
      h.logCalls.some(
        (c) => c.event === "held messages dropped" && c.data?.reason === "replace-abandoned-busy",
      ),
    ).toBe(true);
    expect(commandCtx.switchSession).not.toHaveBeenCalled();

    ctx.isIdle = vi.fn(() => true);
    await fire(handlers, "session_start", {}, ctx);
    expect(
      vi.mocked(pi.sendUserMessage).mock.calls.some((c: any[]) => String(c[0]).includes("等待中的话")),
    ).toBe(false);
    vi.useRealTimers();
  });

  it("已启用且名单为空的目录：重连不重新初始化名单（ADR-0018）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([], {
        enabled: true,
        archived: ["/sessions/archived.jsonl"],
        pendingDestination: true,
      }),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers } = makeFakePi();
    const ctx = makeFakeCtx();
    wechatBridge(pi);
    vi.mocked(writeFile).mockClear();

    await fire(handlers, "session_start", {}, ctx);

    // 名单不该被改写：没有任何名单写盘（enabled 已是 true ⇒ 不再纳入当前会话）。
    expect(
      vi.mocked(writeFile).mock.calls.filter((c: any[]) => String(c[1] ?? "").includes("workspaces")),
    ).toHaveLength(0);
    expect(
      h.logCalls.some((c) => c.event === "workspace enabled for WeChat" && c.data?.listed === 0),
    ).toBe(true);
  });

  it("主动 Disconnect 后手动重连：已初始化的空名单不再纳入当前会话（ADR-0018）", async () => {
    // enabled 被 Disconnect 撤销，但名单早已初始化（旧文件没有 initialized 字段时
    // 由 enabled 迁移推出，这里直接写新格式）。
    mockFiles({
      "wechat-roster.json": JSON.stringify({
        version: 1,
        workspaces: {
          "/proj": {
            enabled: false,
            initialized: true,
            sessions: [],
            archived: ["/sessions/archived.jsonl"],
            pendingDestination: true,
          },
        },
      }),
    });
    const { pi, commands } = makeFakePi();
    const ctx = makeFakeCtx();

    await connect(pi, commands, ctx); // 手动 /wechat 重连

    // 名单里不该被重新纳入当前会话（否则会出现一个用户没选过的恢复入口）。
    expect(
      h.logCalls.some((c) => c.event === "workspace enabled for WeChat" && c.data?.listed === 0),
    ).toBe(true);
  });

  it("归档确认时当前会话已不在名单：不谎报已归档、不进入去向选择（ADR-0018）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
    });
    const { pi, commands } = makeFakePi();
    // 确认提示展示的还是 CURRENT；回 `1` 前 TUI 已切到名单外的会话。
    const { ctx, setPath } = navigableCtx();
    await connect(pi, commands, ctx);

    await bot().onMessageCb(makeMsg("/archive"));
    setPath("/sessions/outside.jsonl");
    await bot().onMessageCb(makeMsg("1"));

    expect(replyTexts().some((t) => t.includes("没有名额可释放"))).toBe(true);
    expect(replyTexts().some((t) => t.startsWith("已归档"))).toBe(false);
    expect(h.logCalls.some((c) => c.event === "session archived")).toBe(false);
  });

  it("派发后未被执行的切换请求不跨实例残留：重连后正文照常派发（ADR-0021）", async () => {
    mockFiles({
      "wechat-roster.json": rosterFile([
        { path: CURRENT, at: 200 },
        { path: OTHER, at: 300 },
      ]),
      "credentials.json": JSON.stringify({ userId: "user1", token: "t" }),
    });
    const { pi, handlers, commands, commandCtx } = makeFakePi();
    const ctx = makeFakeCtx();
    await connect(pi, commands, ctx);

    // 模拟「sendUserMessage 吐掉了派发」：内部命令 handler 永不执行，
    // 此时发生了 /reload 或 TUI 切会话（实例重建），请求不能跟着活到新实例。
    const realSend = vi.mocked(pi.sendUserMessage).getMockImplementation()!;
    vi.mocked(pi.sendUserMessage).mockImplementation(() => {});
    await bot().onMessageCb(makeMsg("/resume"));
    await bot().onMessageCb(makeMsg("1"));
    expect(
      h.logCalls.some((c) => c.event === "message held until session switch completes"),
    ).toBe(false);

    await fire(handlers, "session_shutdown", {}, ctx);
    expect(h.logCalls.some((c) => c.event === "session replace request dropped on shutdown")).toBe(true);

    vi.mocked(pi.sendUserMessage).mockImplementation(realSend);
    await fire(handlers, "session_start", {}, ctx);
    await bot().onMessageCb(makeMsg("重连之后说的话"));

    const turns = vi
      .mocked(pi.sendUserMessage)
      .mock.calls.filter((c: any[]) => c[1]?.deliverAs === "followUp");
    expect(turns).toHaveLength(1); // 不再被残留请求无限期暂存
    expect(commandCtx.switchSession).not.toHaveBeenCalled();
  });
});
