import { describe, it, expect } from "vitest";
import {
  createTimeInjector,
  formatTimeInjectionLine,
} from "../src/time-injection.js";

describe("formatTimeInjectionLine", () => {
  it("输出 YYYY-MM-DD HH:mm:ss ±HH:MM", () => {
    const line = formatTimeInjectionLine(new Date(2026, 7, 24, 21, 10, 3));
    expect(line).toMatch(/^2026-08-24 21:10:03 [+-]\d{2}:\d{2}$/);
  });

  it("个位数月/日/时/分/秒补零", () => {
    const line = formatTimeInjectionLine(new Date(2026, 0, 5, 4, 6, 7));
    expect(line.startsWith("2026-01-05 04:06:07 ")).toBe(true);
  });

  it("偏移与本地时区一致", () => {
    const now = new Date(2026, 7, 24, 12, 0, 0);
    const offsetMinutes = -now.getTimezoneOffset();
    const sign = offsetMinutes < 0 ? "-" : "+";
    const abs = Math.abs(offsetMinutes);
    const expected = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
    expect(formatTimeInjectionLine(now).endsWith(expected)).toBe(true);
  });
});

describe("createTimeInjector", () => {
  it("首次注入返回时间行", () => {
    const injector = createTimeInjector({ intervalMs: 60_000 });
    expect(injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000))).not.toBeNull();
  });

  it("间隔内被节流", () => {
    const injector = createTimeInjector({ intervalMs: 60_000 });
    const first = injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000));
    const second = injector.resolveLine("user1", new Date(1_030_000), new Date(1_030_000));
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it("超过间隔后重新注入", () => {
    const injector = createTimeInjector({ intervalMs: 60_000 });
    injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000));
    expect(injector.resolveLine("user1", new Date(1_060_001), new Date(1_060_001))).not.toBeNull();
  });

  it("节流按会话独立计", () => {
    const injector = createTimeInjector({ intervalMs: 60_000 });
    injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000));
    expect(injector.resolveLine("user2", new Date(1_000_001), new Date(1_000_001))).not.toBeNull();
  });

  it("格式化失败返回 null 而不是抛出（绝不阻断消息）", () => {
    const injector = createTimeInjector({
      format: () => {
        throw new Error("bad tz");
      },
    });
    expect(injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000))).toBeNull();
  });

  it("格式化失败会上报（不再无声），消息照常发", () => {
    const errors: unknown[] = [];
    const injector = createTimeInjector({
      format: () => {
        throw new Error("bad tz");
      },
      onError: (error) => errors.push(error),
    });
    expect(injector.resolveLine("user1", new Date(1_000_000), new Date(1_000_000))).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("无效报文时间返回 null 并上报（不给模型 NaN 时间行）", () => {
    const errors: unknown[] = [];
    const injector = createTimeInjector({ onError: (error) => errors.push(error) });
    expect(
      injector.resolveLine("user1", new Date(Number.NaN), new Date(1_000_000)),
    ).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("节流用墙钟、文案用平台时间：平台时间回退不丢时间行", () => {
    const injector = createTimeInjector({
      intervalMs: 60_000,
      format: (at) => `T${at.getTime()}`,
    });
    const live = injector.resolveLine(
      "user1",
      new Date(10_000_000),
      new Date(10_000_000),
    );
    expect(live).toBe("T10000000");

    // 同批里紧接着到达、平台时间更旧的积压报文：墙钟仍在窗口内 → 节流。
    const sameBatch = injector.resolveLine(
      "user1",
      new Date(9_000_000),
      new Date(10_030_000),
    );
    expect(sameBatch).toBeNull();

    // 窗口过后：即使平台时间比上次注入的更旧，也要给出这一条自己的时间。
    const laterBacklog = injector.resolveLine(
      "user1",
      new Date(9_500_000),
      new Date(10_130_000),
    );
    expect(laterBacklog).toBe("T9500000");
  });
});
