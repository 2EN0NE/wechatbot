import { describe, it, expect } from "vitest";
import {
  ROSTER_LIMIT,
  addSession,
  admitCurrent,
  admitSearchedSession,
  archiveSession,
  emptyRoster,
  newSessionBlocker,
  orderedSessions,
  sanitizeRoster,
  touchSession,
  type RosterSession,
  type WorkspaceRoster,
} from "../src/roster.js";

function session(path: string, at = 0, messageCount = 0): RosterSession {
  return { path, label: path, lastVisitedAt: at, messageCount };
}

function filled(): WorkspaceRoster {
  let roster = emptyRoster();
  for (let i = 0; i < ROSTER_LIMIT; i++) {
    roster = addSession(roster, session(`/s/${i}`, i)).roster;
  }
  return roster;
}

describe("微信可恢复名单（ADR-0018）", () => {
  it("首次启用只纳入当前会话，之后不再自动导入其它会话", () => {
    const first = admitCurrent(emptyRoster(), session("/s/a"));
    expect(first.sessions.map((s) => s.path)).toEqual(["/s/a"]);
    expect(admitCurrent(first, session("/s/b"))).toBe(first);
  });

  it("已归档的会话不会被首次纳入或新建复活", () => {
    const archived = archiveSession(
      addSession(emptyRoster(), session("/s/a")).roster,
      "/s/a",
    ).roster;
    expect(admitCurrent(archived, session("/s/a")).sessions).toEqual([]);
    const readd = addSession(archived, session("/s/a"));
    expect(readd.added).toBe(false);
    expect(readd.reason).toBe("archived");
  });

  it("上限五个，当前会话也占名额", () => {
    const full = filled();
    expect(full.sessions).toHaveLength(ROSTER_LIMIT);
    expect(newSessionBlocker(full, "/s/0")).toBe("full-current-listed");
    expect(newSessionBlocker(full, "/outside")).toBe("full-current-unlisted");
    expect(addSession(full, session("/s/new")).reason).toBe("full");
  });

  it("当前不在名单且已满时，提示要先切入名单内会话", () => {
    expect(newSessionBlocker(filled(), "/outside")).toBe("full-current-unlisted");
    expect(newSessionBlocker(filled(), undefined)).toBe("full-current-unlisted");
  });

  it("归档只移除恢复资格并进入必选去向；不在名单里就没有名额可释放", () => {
    const roster = addSession(emptyRoster(), session("/s/a")).roster;
    const released = archiveSession(roster, "/s/a");
    expect(released.released).toBe(true);
    expect(released.roster.sessions).toEqual([]);
    expect(released.roster.archived).toEqual(["/s/a"]);
    expect(released.roster.pendingDestination).toBe(true);

    const outside = archiveSession(roster, "/outside");
    expect(outside.released).toBe(false);
    expect(outside.roster.pendingDestination).toBe(false);
  });

  it("排序按最近访问近→远，仅查看不更新时间", () => {
    let roster = emptyRoster();
    roster = addSession(roster, session("/s/a", 100)).roster;
    roster = addSession(roster, session("/s/b", 300)).roster;
    expect(orderedSessions(roster).map((s) => s.path)).toEqual(["/s/b", "/s/a"]);
    expect(orderedSessions(roster)).not.toBe(roster.sessions);
  });

  it("访问更新只前移时间，不因旧值回退", () => {
    let roster = addSession(emptyRoster(), session("/s/a", 500)).roster;
    roster = touchSession(roster, "/s/a", 200, 7);
    expect(roster.sessions[0]!.lastVisitedAt).toBe(500);
    expect(roster.sessions[0]!.messageCount).toBe(7);
    expect(touchSession(roster, "/outside", 900)).toBe(roster);
  });

  it("损坏的落盘数据被容忍：不编造会话、不丢整份名单", () => {
    const sanitized = sanitizeRoster({
      enabled: "yes",
      sessions: [
        { path: "/s/a", lastVisitedAt: "x" },
        { path: "" },
        { path: "/s/a" },
        "nope",
      ],
      archived: ["/s/z", 3, "/s/z"],
      pendingDestination: true,
    });
    expect(sanitized.enabled).toBe(false);
    expect(sanitized.sessions).toEqual([
      { path: "/s/a", label: "/s/a", lastVisitedAt: 0, messageCount: 0 },
    ]);
    expect(sanitized.archived).toEqual(["/s/z"]);
    expect(sanitized.pendingDestination).toBe(true);
    expect(sanitizeRoster(null)).toEqual(emptyRoster());
  });

  it("「已初始化」独立于 enabled：断开后不再靠 enabled 推导（ADR-0018）", () => {
    // 旧文件没有 initialized：enabled 只可能在一次成功连接后置真，那时首次纳入必然已发生。
    expect(sanitizeRoster({ enabled: true, sessions: [] }).initialized).toBe(true);
    expect(sanitizeRoster({ enabled: false, sessions: [] }).initialized).toBe(false);
    // 新文件以显式字段为准：Disconnect 撤销 enabled 不得抹掉已初始化。
    expect(sanitizeRoster({ enabled: false, initialized: true, sessions: [] }).initialized).toBe(true);
    expect(admitCurrent(emptyRoster(), session("/s/a")).initialized).toBe(true);
  });
});

describe("检索切入的入列与挤位（ADR-0022）", () => {
  it("名单未满：直接加进去，不挤任何人", () => {
    const roster = addSession(emptyRoster(), session("/s/a", 1)).roster;
    const result = admitSearchedSession(roster, session("/s/new", 99), "/s/a");
    expect(result.added).toBe(true);
    expect(result.evictedPath).toBeUndefined();
    expect(result.roster.sessions.map((s) => s.path)).toEqual(["/s/a", "/s/new"]);
  });

  it("名单满：挤掉最久未访问的一条，并回报被挤者", () => {
    const full = filled(); // /s/0 最旧
    const result = admitSearchedSession(full, session("/s/new", 99), "/s/1");
    expect(result.added).toBe(true);
    expect(result.evictedPath).toBe("/s/0");
    expect(result.roster.sessions.map((s) => s.path)).not.toContain("/s/0");
    expect(result.roster.sessions.map((s) => s.path)).toContain("/s/new");
    expect(result.roster.sessions).toHaveLength(ROSTER_LIMIT);
  });

  it("永不挤掉当前会话：当前恰好最旧时改为挤掉第二旧的", () => {
    const full = filled();
    const result = admitSearchedSession(full, session("/s/new", 99), "/s/0");
    expect(result.evictedPath).toBe("/s/1");
    expect(result.roster.sessions.map((s) => s.path)).toContain("/s/0");
  });

  it("已归档的会话不复归（ADR-0018 的归档语义优先）", () => {
    const archived = { ...emptyRoster(), archived: ["/s/gone"] };
    const result = admitSearchedSession(archived, session("/s/gone", 99), "/s/x");
    expect(result.added).toBe(false);
    expect(result.reason).toBe("archived");
    expect(result.roster.sessions).toEqual([]);
  });

  it("本来就在名单里：更新条目且不算挤位", () => {
    const roster = addSession(emptyRoster(), session("/s/a", 1, 3)).roster;
    const result = admitSearchedSession(roster, session("/s/a", 5, 9), "/s/a");
    expect(result.added).toBe(true);
    expect(result.evictedPath).toBeUndefined();
    expect(result.roster.sessions[0]).toMatchObject({ path: "/s/a", lastVisitedAt: 5, messageCount: 9 });
  });
});
