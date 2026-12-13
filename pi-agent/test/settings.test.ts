// 微信桥配置模型测试。
import { describe, it, expect } from "vitest";
import {
  defaultUserConfig,
  isCommandEnabled,
  effectiveTimeoutSeconds,
  effectiveRosterTtlDays,
  DEFAULT_ROSTER_TTL_DAYS,
  normalizeUserConfig,
  normalizeProjectConfig,
  DEFAULT_TIMEOUT_SECONDS,
  type UserConfig,
  type ProjectConfig,
} from "../src/settings.js";

describe("isCommandEnabled", () => {
  const user: UserConfig = {
    timeoutSeconds: 180,
    rosterTtlDays: 7,
    commands: { status: "on" },
  };
  const empty: ProjectConfig = {};

  it("always enables exempt commands regardless of config", () => {
    expect(isCommandEnabled("stop", true, user, empty)).toBe(true);
    expect(
      isCommandEnabled("stop", true, user, { commands: { stop: "off" } }),
    ).toBe(true);
  });

  it("defaults non-exempt commands to off", () => {
    expect(isCommandEnabled("help", false, user, empty)).toBe(false);
  });

  it("honours the user-level switch", () => {
    expect(isCommandEnabled("status", false, user, empty)).toBe(true);
  });

  it("lets project override user with on/off", () => {
    expect(
      isCommandEnabled("status", false, user, { commands: { status: "off" } }),
    ).toBe(false);
    expect(
      isCommandEnabled("help", false, user, { commands: { help: "on" } }),
    ).toBe(true);
  });

  it("falls back to user when project says inherit", () => {
    expect(
      isCommandEnabled("status", false, user, {
        commands: { status: "inherit" },
      }),
    ).toBe(true);
  });
});

describe("effectiveTimeoutSeconds", () => {
  it("uses project value when present", () => {
    expect(
      effectiveTimeoutSeconds(
        { timeoutSeconds: 180, rosterTtlDays: 7, commands: {} },
        { timeoutSeconds: 300 },
      ),
    ).toBe(300);
  });

  it("falls back to user, then default", () => {
    expect(
      effectiveTimeoutSeconds({ timeoutSeconds: 120, rosterTtlDays: 7, commands: {} }, {}),
    ).toBe(120);
    expect(effectiveTimeoutSeconds(defaultUserConfig(), {})).toBe(
      DEFAULT_TIMEOUT_SECONDS,
    );
  });

  it("rejects non-positive values with the default", () => {
    expect(
      effectiveTimeoutSeconds({ timeoutSeconds: 0, rosterTtlDays: 7, commands: {} }, {}),
    ).toBe(DEFAULT_TIMEOUT_SECONDS);
  });
});

describe("defaultUserConfig", () => {
  it("默认开 help（发现入口），其余命令关", () => {
    const cfg = defaultUserConfig();
    expect(cfg.commands.help).toBe("on");
    expect(cfg.commands.status).toBeUndefined();
    expect(cfg.timeoutSeconds).toBe(DEFAULT_TIMEOUT_SECONDS);
  });
});

describe("normalizeUserConfig", () => {
  it("returns defaults for garbage input", () => {
    expect(normalizeUserConfig(null)).toEqual(defaultUserConfig());
    expect(normalizeUserConfig("x")).toEqual(defaultUserConfig());
    expect(normalizeUserConfig(42)).toEqual(defaultUserConfig());
  });

  it("coerces timeout and drops invalid command values", () => {
    const out = normalizeUserConfig({
      timeoutSeconds: 90,
      commands: { status: "on", help: "nope", bad: 1 },
    });
    expect(out.timeoutSeconds).toBe(90);
    // 默认 help:on / refresh:on 保留；输入里的 status:on 生效；help:"nope"/bad 被丢弃。
    expect(out.commands).toEqual({ help: "on", refresh: "on", status: "on" });
  });

  it("explicit help off is respected", () => {
    const out = normalizeUserConfig({ commands: { help: "off" } });
    expect(out.commands.help).toBe("off");
  });

  it("ignores non-positive timeouts", () => {
    expect(normalizeUserConfig({ timeoutSeconds: -5 }).timeoutSeconds).toBe(
      DEFAULT_TIMEOUT_SECONDS,
    );
  });

  it("rosterTtlDays：0 与数字字符串照收，null / 布尔 / 数组落到默认 7", () => {
    // `Number(null)` 是 0：不挡住的话，手改坏一个 null 就等于「静默关闭淘汰」。
    expect(normalizeUserConfig({ rosterTtlDays: 0 }).rosterTtlDays).toBe(0);
    expect(normalizeUserConfig({ rosterTtlDays: "14" }).rosterTtlDays).toBe(14);
    expect(normalizeUserConfig({ rosterTtlDays: 7.9 }).rosterTtlDays).toBe(7);
    for (const bad of [null, true, false, [], {}, "", "abc", -1, Infinity]) {
      expect(normalizeUserConfig({ rosterTtlDays: bad }).rosterTtlDays).toBe(
        DEFAULT_ROSTER_TTL_DAYS,
      );
    }
  });

  it("保留非空 allowedUserId，丢弃空串与非字符串", () => {
    expect(normalizeUserConfig({ allowedUserId: "wxid_1" }).allowedUserId).toBe(
      "wxid_1",
    );
    // 保留时 trim 首尾空白，避免带空白的值永不匹配、锁死白名单（无配对回退）。
    expect(
      normalizeUserConfig({ allowedUserId: "  wxid_1  " }).allowedUserId,
    ).toBe("wxid_1");
    expect(
      normalizeUserConfig({ allowedUserId: "" }).allowedUserId,
    ).toBeUndefined();
    expect(
      normalizeUserConfig({ allowedUserId: "  " }).allowedUserId,
    ).toBeUndefined();
    expect(
      normalizeUserConfig({ allowedUserId: 42 }).allowedUserId,
    ).toBeUndefined();
  });
});

describe("normalizeProjectConfig", () => {
  it("returns empty for garbage input", () => {
    expect(normalizeProjectConfig(null)).toEqual({});
    expect(normalizeProjectConfig("x")).toEqual({});
  });

  it("keeps only valid project switches", () => {
    const out = normalizeProjectConfig({
      timeoutSeconds: 240,
      commands: { status: "on", help: "inherit", bad: "off" },
    });
    expect(out.timeoutSeconds).toBe(240);
    expect(out.commands).toEqual({ status: "on", help: "inherit", bad: "off" });
  });
});

describe("effectiveRosterTtlDays（ADR-0025 D5）", () => {
  const user = { ...defaultUserConfig() };

  it("默认 7 天", () => {
    expect(user.rosterTtlDays).toBe(DEFAULT_ROSTER_TTL_DAYS);
    expect(effectiveRosterTtlDays(defaultUserConfig(), {})).toBe(7);
  });

  it("项目级覆盖用户级；未设则继承用户级", () => {
    expect(effectiveRosterTtlDays({ ...user, rosterTtlDays: 14 }, { rosterTtlDays: 3 })).toBe(3);
    expect(effectiveRosterTtlDays({ ...user, rosterTtlDays: 14 }, {})).toBe(14);
  });

  it("0 = 关闭，是合法值而不是缺失", () => {
    expect(effectiveRosterTtlDays({ ...user, rosterTtlDays: 0 }, {})).toBe(0);
    expect(effectiveRosterTtlDays({ ...user, rosterTtlDays: 7 }, { rosterTtlDays: 0 })).toBe(0);
  });

  it("负数等非法值落回默认", () => {
    expect(effectiveRosterTtlDays({ ...user, rosterTtlDays: -3 }, {})).toBe(7);
  });

  it("normalize 不吃掉 0，也丢弃非法值", () => {
    expect(normalizeUserConfig({ rosterTtlDays: 0 }).rosterTtlDays).toBe(0);
    expect(normalizeUserConfig({ rosterTtlDays: -1 }).rosterTtlDays).toBe(7);
    expect(normalizeProjectConfig({ rosterTtlDays: 0 }).rosterTtlDays).toBe(0);
    expect(normalizeProjectConfig({ rosterTtlDays: 30 }).rosterTtlDays).toBe(30);
  });
});
