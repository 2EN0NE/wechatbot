import { describe, it, expect, vi } from "vitest";
import {
  getProcessBirthId,
  getProcessLiveness,
  isProcessAlive,
} from "../src/process-identity.js";

/** 构造一份 /proc/<pid>/stat：第 22 个字段（slicing 后 index 19）是 starttime。 */
function procStat(startTicks: string): string {
  return `1234 (node) S ${"0 ".repeat(18)}${startTicks}`;
}

describe("isProcessAlive", () => {
  it("自身进程一定活着", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("非法 pid 直接判死", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
  });

  it("不存在的 pid 判死", () => {
    expect(isProcessAlive(2 ** 30)).toBe(false);
  });
});

describe("getProcessBirthId", () => {
  it("linux 上取 starttime 作为指纹", () => {
    expect(
      getProcessBirthId(4242, {
        platform: "linux",
        readProcStat: () => procStat("88888"),
      }),
    ).toBe("4242:start:88888");
  });

  it("linux 元数据不可读时无法证明", () => {
    expect(
      getProcessBirthId(4242, {
        platform: "linux",
        readProcStat: () => {
          throw new Error("EACCES");
        },
      }),
    ).toBeUndefined();
  });

  it("darwin 上取进程启动时间指纹", () => {
    expect(
      getProcessBirthId(4242, {
        platform: "darwin",
        readDarwinProcessStart: () => "Mon Aug 24 21:10:03 2026",
      }),
    ).toMatch(/^4242:start-utc:[0-9a-f]{16}$/);
  });

  it.skipIf(process.platform !== "darwin")("真实 ps 的指纹不受调用方时区影响", () => {
    try {
      vi.stubEnv("TZ", "UTC");
      const utc = getProcessBirthId(process.pid);
      vi.stubEnv("TZ", "Asia/Tokyo");
      expect(utc).toBeDefined();
      expect(getProcessBirthId(process.pid)).toBe(utc);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("其它平台（含 win32）无法证明", () => {
    expect(getProcessBirthId(4242, { platform: "win32" })).toBeUndefined();
  });
});

describe("getProcessLiveness", () => {
  const linux = (startTicks: string) => ({
    platform: "linux" as const,
    readProcStat: () => procStat(startTicks),
    isAlive: () => true,
  });

  it("进程不存在 → dead", () => {
    expect(
      getProcessLiveness(4242, "4242:start:1", {
        platform: "linux",
        isAlive: () => false,
      }),
    ).toBe("dead");
  });

  it("指纹一致 → alive", () => {
    expect(getProcessLiveness(4242, "4242:start:88888", linux("88888"))).toBe(
      "alive",
    );
  });

  it("指纹不一致（pid 被复用）→ dead", () => {
    expect(getProcessLiveness(4242, "4242:start:11111", linux("88888"))).toBe(
      "dead",
    );
  });

  it("macOS 活进程的旧版时区指纹不能当成 PID 复用", () => {
    expect(getProcessLiveness(4242, "4242:start:old", {
      platform: "darwin", isAlive: () => true, readDarwinProcessStart: () => "Mon Aug 24 21:10:03 2026",
    })).toBe("unverifiable");
  });

  it("未记录指纹 → unverifiable", () => {
    expect(getProcessLiveness(4242, null, linux("88888"))).toBe("unverifiable");
  });

  it("元数据不可读 → unverifiable", () => {
    expect(
      getProcessLiveness(4242, "4242:start:88888", {
        platform: "linux",
        readProcStat: () => {
          throw new Error("EACCES");
        },
        isAlive: () => true,
      }),
    ).toBe("unverifiable");
  });
});
