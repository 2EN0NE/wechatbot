/**
 * 微信可恢复名单（ADR-0018）：纯逻辑，无 IO / 无 pi 运行时依赖。
 *
 * 名单按 pi 工作目录隔离，最多五个，引用原生 pi 会话（`path` 是会话文件路径，即身份）。
 * 它只表达「微信允许切到哪些会话」，不持有对话内容——正文与历史仍由 pi 管。
 */

export const ROSTER_LIMIT = 5;

export interface RosterSession {
  /** 会话文件路径：名单里的身份，不随展示名或排序变化。 */
  path: string;
  /** 展示名（会话名或首句摘要），仅用于菜单。 */
  label: string;
  /** 最近一次正式微信对话或成功切入的时间（毫秒）。 */
  lastVisitedAt: number;
  /** 该会话的消息条目数（pi 原生选择器口径），作为列列表时的兜底。 */
  messageCount: number;
}

export interface WorkspaceRoster {
  /** 该工作目录是否已在微信成功连接过（ADR-0019 的自动连接依据）。 */
  enabled: boolean;
  /**
   * 名单是否已初始化（ADR-0018）：首次启用纳入当前会话后置真。
   * 不能拿 `enabled` 兼任：主动 Disconnect 会撤销授权，但已初始化的空名单仍是有效状态。
   */
  initialized: boolean;
  sessions: RosterSession[];
  /** 已归档的会话路径：不再自动出现在名单里（ADR-0018）。 */
  archived: string[];
  /** 归档后尚未选定去向（ADR-0018 的必选步骤）。 */
  pendingDestination: boolean;
}

export type NewSessionBlocker =
  | "ok"
  /** 已满且当前会话在名单内：删掉任意一个即可腾出名额。 */
  | "full-current-listed"
  /** 已满且当前会话不在名单内：必须先切入名单内会话才能归档释放名额。 */
  | "full-current-unlisted";

export function emptyRoster(): WorkspaceRoster {
  return { enabled: false, initialized: false, sessions: [], archived: [], pendingDestination: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 容忍损坏字段：坏值一律丢弃，不编造会话，也不因为一行坏数据丢掉整份名单。 */
export function sanitizeRoster(raw: unknown): WorkspaceRoster {
  if (!isRecord(raw)) return emptyRoster();
  const sessions: RosterSession[] = [];
  const seenPaths = new Set<string>();
  if (Array.isArray(raw.sessions)) {
    for (const item of raw.sessions) {
      if (!isRecord(item)) continue;
      const path = text(item.path);
      if (!path || seenPaths.has(path)) continue;
      seenPaths.add(path);
      sessions.push({
        path,
        label: text(item.label, path),
        lastVisitedAt: typeof item.lastVisitedAt === "number" && Number.isFinite(item.lastVisitedAt) ? item.lastVisitedAt : 0,
        messageCount: typeof item.messageCount === "number" && Number.isFinite(item.messageCount) ? item.messageCount : 0,
      });
      if (sessions.length >= ROSTER_LIMIT) break;
    }
  }
  const archived = Array.isArray(raw.archived)
    ? [...new Set(raw.archived.filter((item): item is string => typeof item === "string" && item !== ""))]
    : [];
  return {
    enabled: raw.enabled === true,
    // 旧文件没有这个字段：`enabled` 只可能在一次成功连接后置真，那时首次纳入必然已发生，
    // 所以拿它做一次性迁移是安全的（否则升级后已归档的空名单会被重新初始化）。
    initialized: raw.initialized === true || raw.enabled === true,
    sessions,
    archived,
    pendingDestination: raw.pendingDestination === true,
  };
}

export function isListed(roster: WorkspaceRoster, path: string | undefined): boolean {
  if (!path) return false;
  return roster.sessions.some((session) => session.path === path);
}

/** 菜单顺序：最近访问近→远；同刻按路径稳定排序，避免每次渲染抖动。 */
export function orderedSessions(roster: WorkspaceRoster): RosterSession[] {
  return [...roster.sessions].sort(
    (a, b) => b.lastVisitedAt - a.lastVisitedAt || a.path.localeCompare(b.path),
  );
}

export function newSessionBlocker(
  roster: WorkspaceRoster,
  currentPath: string | undefined,
): NewSessionBlocker {
  if (roster.sessions.length < ROSTER_LIMIT) return "ok";
  return isListed(roster, currentPath) ? "full-current-listed" : "full-current-unlisted";
}

/**
 * 首次启用时纳入当前会话（ADR-0018）：只做这一次，之后不自动导入 pi 全局历史，
 * 也不把已归档的会话加回来。无论是否真的纳入，都会把「已初始化」置真——
 * 名单为空也是有效状态，不能被下一次连接当成首次启用。
 */
export function admitCurrent(roster: WorkspaceRoster, session: RosterSession): WorkspaceRoster {
  const initialized = roster.initialized ? roster : { ...roster, initialized: true };
  if (roster.sessions.length > 0 || roster.archived.includes(session.path)) return initialized;
  return { ...initialized, sessions: [session] };
}

export interface AddSessionResult {
  roster: WorkspaceRoster;
  added: boolean;
  reason?: "full" | "archived";
}

/** 新会话建立后占名额；已归档的会话不会被这条路径复活。 */
export function addSession(roster: WorkspaceRoster, session: RosterSession): AddSessionResult {
  if (roster.archived.includes(session.path)) return { roster, added: false, reason: "archived" };
  const existing = roster.sessions.find((item) => item.path === session.path);
  if (existing) {
    return {
      roster: {
        ...roster,
        sessions: roster.sessions.map((item) =>
          item.path === session.path ? { ...item, ...session } : item,
        ),
      },
      added: true,
    };
  }
  if (roster.sessions.length >= ROSTER_LIMIT) return { roster, added: false, reason: "full" };
  return { roster: { ...roster, sessions: [...roster.sessions, session] }, added: true };
}

/** 检索切入（ADR-0022）的入列结果：满额时挤掉「最久未访问且不是当前会话」的一条。 */
export interface AdmitSearchedResult {
  roster: WorkspaceRoster;
  /** 目标已入列（本来就是名单成员也算）。 */
  added: boolean;
  /** 被挤掉的会话路径：调用方要能告诉用户「谁被顶掉了」。 */
  evictedPath?: string;
  reason?: "archived";
}

/**
 * 检索切入前把目标纳入名单（ADR-0022）。与 addSession 的差别：满额时自动挤位，
 * 而不是拒绝——否则「搜到了却切不过去」。挤位规则：最久未访问、且不是当前会话；
 * 已归档的会话不复归（ADR-0018：归档就是不能再从微信选回）。
 */
export function admitSearchedSession(
  roster: WorkspaceRoster,
  session: RosterSession,
  currentPath: string | undefined,
): AdmitSearchedResult {
  if (roster.archived.includes(session.path)) {
    return { roster, added: false, reason: "archived" };
  }
  const existing = roster.sessions.find((item) => item.path === session.path);
  if (existing) {
    return {
      roster: {
        ...roster,
        sessions: roster.sessions.map((item) =>
          item.path === session.path ? { ...item, ...session } : item,
        ),
      },
      added: true,
    };
  }
  let evictedPath: string | undefined;
  let sessions = roster.sessions;
  if (sessions.length >= ROSTER_LIMIT) {
    // 当前会话永远不挤：否则用户搜一下就把自己脚下这块地板抽了。
    // 「满额但没有可挤的」在 ROSTER_LIMIT=5 下不可达（当前会话最多占 1 个名额），
    // 因此不为它写死路；ROSTER_LIMIT 若降到 1 需要重新考虑这里。
    const victim = [...sessions]
      .filter((item) => item.path !== currentPath)
      .sort((a, b) => a.lastVisitedAt - b.lastVisitedAt || a.path.localeCompare(b.path))[0]!;
    evictedPath = victim.path;
    sessions = sessions.filter((item) => item.path !== victim.path);
  }
  return {
    roster: { ...roster, sessions: [...sessions, session] },
    added: true,
    ...(evictedPath ? { evictedPath } : {}),
  };
}

export interface ArchiveResult {
  roster: WorkspaceRoster;
  /** 当前会话本来就不在名单里 → 没有名额可释放，也不进入去向选择。 */
  released: boolean;
}

/** 归档：只移除微信恢复资格，pi 原始会话文件与历史不受影响。 */
export function archiveSession(roster: WorkspaceRoster, path: string | undefined): ArchiveResult {
  if (!isListed(roster, path)) return { roster, released: false };
  return {
    roster: {
      ...roster,
      sessions: roster.sessions.filter((session) => session.path !== path),
      archived: [...new Set([...roster.archived, path!])],
      pendingDestination: true,
    },
    released: true,
  };
}

/** 访问更新：正式对话或成功切入都算一次，仅查看列表不算。 */
export function touchSession(
  roster: WorkspaceRoster,
  path: string | undefined,
  at: number,
  messageCount?: number,
): WorkspaceRoster {
  if (!path) return roster;
  let changed = false;
  const sessions = roster.sessions.map((session) => {
    if (session.path !== path) return session;
    changed = true;
    return {
      ...session,
      lastVisitedAt: Math.max(session.lastVisitedAt, at),
      ...(typeof messageCount === "number" && Number.isFinite(messageCount) ? { messageCount } : {}),
    };
  });
  return changed ? { ...roster, sessions } : roster;
}

export function markEnabled(roster: WorkspaceRoster, enabled = true): WorkspaceRoster {
  return roster.enabled === enabled ? roster : { ...roster, enabled };
}

export function setPendingDestination(roster: WorkspaceRoster, pending: boolean): WorkspaceRoster {
  return roster.pendingDestination === pending ? roster : { ...roster, pendingDestination: pending };
}

// ── 过期淘汰（ADR-0025）───────────────────────────────────

export interface ExpireInput {
  /**
   * path → 最近活跃时间（毫秒）。调用方传 `max(最近访问, 会话文件 mtime)`；
   * 读不到 mtime 的 path **不要**放进来，这里会退回 `lastVisitedAt`，
   * 而不是把 IO 失败当成「从未活跃」。
   */
  lastActiveAt: ReadonlyMap<string, number>;
  now: number;
  /** 窗口（天）。`0` = 关闭，一条也不动。 */
  ttlDays: number;
  /** 当前 pi 会话：永远不清除。 */
  currentPath?: string;
}

export interface ExpireResult {
  /** 无变化时返回**原对象**（roster-store 靠身份判定要不要写盘）。 */
  roster: WorkspaceRoster;
  /** 被移出的会话，按名单顺序；调用方用它打日志与菜单脚注。 */
  removed: RosterSession[];
}

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * 把长期未活跃的会话移出微信可恢复名单：不删会话、不进 `archived`、不动其它字段。
 * 判据是「最近活跃」而不是「最近访问」——本地打开会话也算活跃（ADR-0025 D2）。
 */
export function expireSessions(
  roster: WorkspaceRoster,
  input: ExpireInput,
): ExpireResult {
  if (!(input.ttlDays > 0) || roster.sessions.length === 0) {
    return { roster, removed: [] };
  }
  const cutoff = input.now - input.ttlDays * MS_PER_DAY;
  const kept: RosterSession[] = [];
  const removed: RosterSession[] = [];
  for (const session of roster.sessions) {
    // 当前会话永远不清：与检索挤位同一戒律，不能抽掉脚下地板。
    if (session.path === input.currentPath) {
      kept.push(session);
      continue;
    }
    const mtime = input.lastActiveAt.get(session.path);
    const activeAt =
      typeof mtime === "number" && Number.isFinite(mtime)
        ? Math.max(session.lastVisitedAt, mtime)
        : session.lastVisitedAt;
    // 活跃时间未知（0 / 负数 / 非有限数）一律保留：宁可少清，也不把「不知道」当成「很久以前」。
    // 老版本写下的名单、以及没带访问时间的条目都会落到这一支。
    if (!Number.isFinite(activeAt) || activeAt <= 0) {
      kept.push(session);
      continue;
    }
    if (activeAt < cutoff) removed.push(session);
    else kept.push(session);
  }
  if (removed.length === 0) return { roster, removed };
  return { roster: { ...roster, sessions: kept }, removed };
}
