import { describe, it, expect } from "vitest";
import { BRIDGE_NOTICE_PREFIX, bridgeNotices, describeAge, originLabel, withBridgeNoticePrefix } from "../src/origin.js";

describe("withBridgeNoticePrefix", () => {
  it("给桥主动推送的消息加 [bridge] 前缀", () => {
    expect(withBridgeNoticePrefix("处理失败")).toBe("[bridge] 处理失败");
  });

  it("幂等：已带前缀不叠加", () => {
    expect(withBridgeNoticePrefix("[bridge] 处理失败")).toBe("[bridge] 处理失败");
  });

  it("前缀常量与展示一致", () => {
    expect(BRIDGE_NOTICE_PREFIX).toBe("[bridge]");
  });
});

describe("originLabel", () => {
  it("区分渠道输入与本地输入", () => {
    expect(originLabel("channel-input")).toContain("wechat");
    expect(originLabel("local-input")).toContain("tui");
    expect(originLabel("unknown")).toBe("unknown");
  });
});

describe("bridgeNotices 文案", () => {
  it("超时提醒带前缀并报告进度", () => {
    const text = bridgeNotices.inactivityTimeout(180, "正在读文件");
    expect(text.startsWith("[bridge] ")).toBe(true);
    expect(text).toContain("180");
    expect(text).toContain("正在读文件");
    expect(text).toContain("stop");
  });

  it("超时提醒在无进度时给出占位", () => {
    expect(bridgeNotices.inactivityTimeout(180, null)).toContain("尚未产生输出");
  });

  it("发送失败把错误压成单行", () => {
    expect(bridgeNotices.sendFailure("line1\nline2")).toBe(
      "[bridge] 消息处理失败：line1 line2",
    );
  });

  it("积压超限话术说明条数、上限与去处", () => {
    const text = bridgeNotices.backlogOverflow(25, 7200, 20);
    expect(text.startsWith("[bridge] ")).toBe(true);
    expect(text).toContain("25");
    expect(text).toContain("20 条上限");
    expect(text).toContain("2 小时前");
    expect(text).toContain("转存");
    expect(text).toContain("图片 / 语音 / 文件未保留");
    // 条数口径 = 逻辑消息数；报文数不同时才单独说明，别让「25 条超过 20 条上限」自相矛盾
    expect(text).not.toContain("条报文");
  });

  it("拆包报文比逻辑消息多时，额外说明报文条数", () => {
    const text = bridgeNotices.backlogOverflow(21, 7200, 20, 25);
    expect(text).toContain("21 条消息");
    expect(text).toContain("共 25 条报文");
    expect(text).toContain("20 条上限");
  });
  it("TUI 转存正文与微信回执同一套话术（archived 时给归档路径）", () => {
    const text = bridgeNotices.backlogTransferredToTui({
      count: 21,
      packetCount: 25,
      limit: 20,
      oldestAgeSeconds: 7200,
      archivePath: "/home/u/.pi/agent/wechat-backlog-1.json",
      digest: "1. [2026-08-24 21:10:03 +08:00] old",
    });
    expect(text.startsWith("[bridge] ")).toBe(true);
    expect(text).toContain("21 条消息");
    expect(text).toContain("共 25 条报文");
    expect(text).toContain("20 条上限");
    expect(text).toContain("2 小时前");
    expect(text).toContain("完整文字内容");
    expect(text).toContain("wechat-backlog-1.json");
    expect(text).toContain("1. [2026-08-24 21:10:03 +08:00] old");
  });

  it("归档写盘失败时正文说明只有摘要（不给假路径）", () => {
    const text = bridgeNotices.backlogTransferredToTui({
      count: 21,
      packetCount: 21,
      limit: 20,
      oldestAgeSeconds: 7200,
      archivePath: null,
      digest: "1. old",
    });
    expect(text).toContain("归档写入失败");
    expect(text).not.toContain("完整文字内容");
    // 条数口径相同则不提报文数（否则是「21 条消息（共 21 条报文）」这种废话）
    expect(text).not.toContain("条报文");
  });
});

describe("describeAge", () => {
  it("按秒/分/小时分档", () => {
    expect(describeAge(30)).toBe("30 秒前");
    expect(describeAge(120)).toBe("2 分钟前");
    expect(describeAge(7200)).toBe("2 小时前");
  });
});
