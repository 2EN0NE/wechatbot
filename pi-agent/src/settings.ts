/**
 * 微信桥配置模型（纯逻辑，无 IO / 无 pi 运行时依赖）。
 *
 * 持久化到 wechatbot.json：用户级（每条命令 开/关，默认关）+ 项目级
 * （每条命令 继承/开/关，默认继承）。超时阈值同文件、同继承逻辑。
 * 见 docs/adr/0007-command-passthrough.md。
 */

/**
 * 默认不活跃超时（秒）。
 *
 * 微信是异步对话：3 分钟静默对手机用户太长，卡住的观感差。改成 60 秒——提示本身不中止、
 * 每轮至多一条、回复无需理会（ADR-0006 事后补充），误报代价低。
 */
export const DEFAULT_TIMEOUT_SECONDS = 60;

/**
 * 默认过期淘汰窗口（天）：一周。`0` 表示关闭。
 * 见 docs/adr/0025-wechat-roster-expiry.md。
 */
export const DEFAULT_ROSTER_TTL_DAYS = 7;

export type Switch = "on" | "off";
export type ProjectSwitch = "inherit" | Switch;

export interface UserConfig {
  timeoutSeconds: number;
  /** 微信可恢复名单的过期淘汰窗口（天），0 = 关闭。 */
  rosterTtlDays: number;
  commands: Record<string, Switch>;
  /** 发送者白名单（ADR-0010）：未设 = 首用户配对；设了 = 显式锁定。 */
  allowedUserId?: string;
}

export interface ProjectConfig {
  timeoutSeconds?: number;
  /** 缺省即继承用户级；显式 `0` 是「本目录关闭」。 */
  rosterTtlDays?: number;
  commands?: Record<string, ProjectSwitch>;
}

export function defaultUserConfig(): UserConfig {
  // help / refresh 默认开（发现入口 + 取回结果的入口），其余命令默认关；
  // 豁免命令与配置无关。见 adr/0009 与 adr/0026 D6。
  return {
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    rosterTtlDays: DEFAULT_ROSTER_TTL_DAYS,
    commands: { help: "on", refresh: "on" },
  };
}

/** 某命令是否在微信端启用。豁免命令恒开，与配置无关。 */
export function isCommandEnabled(
  id: string,
  exempt: boolean,
  user: UserConfig,
  project: ProjectConfig,
): boolean {
  if (exempt) return true;
  const p = project.commands?.[id];
  if (p && p !== "inherit") return p === "on";
  return (user.commands[id] ?? "off") === "on";
}

/** 生效的不活跃超时阈值（秒）。项目级非空则覆盖，否则落回用户级，再落回默认。 */
export function effectiveTimeoutSeconds(
  user: UserConfig,
  project: ProjectConfig,
): number {
  const t =
    project.timeoutSeconds ?? user.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  return t > 0 ? t : DEFAULT_TIMEOUT_SECONDS;
}

/**
 * 生效的过期淘汰窗口（天）。项目级非空则覆盖，否则落回用户级，再落回默认。
 * `0` 是合法值（关闭），不当成缺失；负数等非法值落回默认。
 */
export function effectiveRosterTtlDays(
  user: UserConfig,
  project: ProjectConfig,
): number {
  const t =
    project.rosterTtlDays ?? user.rosterTtlDays ?? DEFAULT_ROSTER_TTL_DAYS;
  return Number.isFinite(t) && t >= 0 ? Math.floor(t) : DEFAULT_ROSTER_TTL_DAYS;
}

/**
 * 解析「过期淘汰窗口」：只接受数字与数字字符串，`0` 合法（关闭）。
 *
 * 不能用 `Number(...)` 直接转：`null` / `false` / `[]` 都会被转成 `0`，等于把「手改坏了」
 * 静默解释成「关闭淘汰」；`true` 会变成 1 天。这些都不是用户能表达的意图。
 */
function parseTtlDays(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  }
  return undefined;
}

/** 防御性解析：把未知 JSON 归一化为合法 UserConfig。 */
export function normalizeUserConfig(raw: unknown): UserConfig {
  const base = defaultUserConfig();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const timeout = Number(r.timeoutSeconds);
  if (Number.isFinite(timeout) && timeout > 0) {
    base.timeoutSeconds = Math.floor(timeout);
  }
  // 0 是合法值（关闭过期淘汰），不当缺失吃掉。
  const ttl = parseTtlDays(r.rosterTtlDays);
  if (ttl !== undefined) base.rosterTtlDays = ttl;
  const commands = r.commands;
  if (commands && typeof commands === "object") {
    for (const [k, v] of Object.entries(commands as Record<string, unknown>)) {
      if (v === "on" || v === "off") base.commands[k] = v;
    }
  }
  const allowedUserId = r.allowedUserId;
  if (typeof allowedUserId === "string" && allowedUserId.trim() !== "") {
    base.allowedUserId = allowedUserId.trim();
  }
  return base;
}

/** 防御性解析：把未知 JSON 归一化为合法 ProjectConfig。 */
export function normalizeProjectConfig(raw: unknown): ProjectConfig {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: ProjectConfig = {};
  const timeout = Number(r.timeoutSeconds);
  if (Number.isFinite(timeout) && timeout > 0) {
    out.timeoutSeconds = Math.floor(timeout);
  }
  const ttl = parseTtlDays(r.rosterTtlDays);
  if (ttl !== undefined) out.rosterTtlDays = ttl;
  const commands = r.commands;
  if (commands && typeof commands === "object") {
    out.commands = {};
    for (const [k, v] of Object.entries(commands as Record<string, unknown>)) {
      if (v === "on" || v === "off" || v === "inherit") {
        out.commands[k] = v;
      }
    }
  }
  return out;
}
