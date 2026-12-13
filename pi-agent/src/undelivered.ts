/**
 * 未送达回复（纯逻辑，无 IO / 无 pi 运行时依赖）。见 docs/adr/0026-undelivered-reply-catchup.md。
 *
 * 桥只给自己派的 run 发正文；不是由微信入站派生的 run（委派结果回流、其他扩展唤醒）产出的
 * 最后一条正文原本会被丢掉。这条链路把它记成「未送达回复」：先主动推送，推不成功留作补发。
 *
 * 身份用 pi 会话条目的 `id`，不另存正文副本——正文权威在 pi，重发时按 id 取回。
 * 本条模块只做「从条目里读出状态」与「算出这轮该送哪几条」，不碰网络、不碰文件。
 */

/** 未送达标记的 customType（`pi.appendEntry`）。 */
export const UNDELIVERED_CUSTOM_TYPE = "wechat-undelivered";
/** 已送达标记的 customType：推成功或补发成功都记它，append-only。 */
export const REFRESHED_CUSTOM_TYPE = "wechat-refreshed";

/** 一次补发最多送多少条；沿用 ADR-0015 的 20 条阈值，不新造数字。 */
export const CATCHUP_LIMIT = 20;

export interface UndeliveredMark {
  entryId: string;
  /** 记录时刻（毫秒），只用于排序与日志。 */
  at: number;
}

/**
 * 会话条目在**本模块**用到的兼容子集（pi 的 `SessionEntry` 满足它）。
 * 只读、不校验版本：读不懂的条目一律跳过，不编造。
 */
export interface EntryLike {
  type?: string;
  id?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; content?: unknown };
}

export interface UndeliveredItem {
  entryId: string;
  at: number;
  text: string;
}

export interface CatchUpPlan {
  /** 本轮要送的条目，按记录时间升序。 */
  items: UndeliveredItem[];
  /** 超过上限被挤掉的较早条目（用于 `[bridge]` 说明）。 */
  droppedIds: string[];
  /** 条目已在会话里找不到（历史被裁剪）：按已处理记账，不再无限挂着。 */
  missingIds: string[];
}

/** 从消息 content 取纯文本；图片 / 工具调用块不算文本（与 session-recap 同口径）。 */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

/**
 * 标记校验：`entryId` 与 `at` 都必须合法。
 *
 * `at` 一并校验是因为本模块的契约是「读不懂的条目一律跳过，不编造」（见文件头）：
 * 只校验 `entryId` 时，手改过 / 旧格式的标记会带着 `undefined` 的 `at` 进来，
 * `pendingMarks` 的 `a.at - b.at` 就是 `NaN`（排序退化成不稳定），`UndeliveredItem.at`
 * 也会与声明为 `number` 的类型对不上。
 */
function isMark(value: unknown): value is UndeliveredMark {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.entryId === "string" &&
    v.entryId !== "" &&
    typeof v.at === "number" &&
    Number.isFinite(v.at)
  );
}

function refreshedIds(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  const ids = (data as { ids?: unknown }).ids;
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === "string" && id !== "");
}

export interface UndeliveredState {
  marks: UndeliveredMark[];
  /** 已经推成功 / 补发成功的条目 id。 */
  delivered: Set<string>;
}

/**
 * 从会话条目里读出未送达状态。
 * 同一 entryId 重复记录只保留最早那次（推失败重记不应该改排序）。
 */
export function readUndeliveredState(
  entries: readonly EntryLike[],
): UndeliveredState {
  const marks = new Map<string, UndeliveredMark>();
  const delivered = new Set<string>();
  for (const entry of entries) {
    if (entry?.type !== "custom") continue;
    if (entry.customType === UNDELIVERED_CUSTOM_TYPE && isMark(entry.data)) {
      const mark = entry.data;
      const existing = marks.get(mark.entryId);
      if (!existing || mark.at < existing.at) marks.set(mark.entryId, mark);
    } else if (entry.customType === REFRESHED_CUSTOM_TYPE) {
      for (const id of refreshedIds(entry.data)) delivered.add(id);
    }
  }
  return { marks: [...marks.values()], delivered };
}

/** 尚未送达的标记，按记录时间升序（同刻按 entryId 稳定排序，避免每次渲染抖动）。 */
export function pendingMarks(
  state: UndeliveredState,
): UndeliveredMark[] {
  return state.marks
    .filter((mark) => !state.delivered.has(mark.entryId))
    .sort((a, b) => a.at - b.at || a.entryId.localeCompare(b.entryId));
}

/** 待补发条数（状态栏 `+N pending` 的口径）。 */
export function pendingCount(state: UndeliveredState): number {
  return state.marks.filter((mark) => !state.delivered.has(mark.entryId)).length;
}

/**
 * 会话里最后一条 assistant 消息条目。
 *
 * 结算未认领 run 时用它取 entryId：那个 run 的最后一句话就是会话里最新的一条 assistant 条目。
 * 没有正文的条目（纯 tool call）跳过——ADR-0026 D1 要的是「回复人的最后一句」。
 */
export function lastAssistantEntry(
  entries: readonly EntryLike[],
): { entryId: string; text: string } | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const text = messageText(entry.message.content).trim();
    if (!text || typeof entry.id !== "string") continue;
    return { entryId: entry.id, text };
  }
  return undefined;
}

/**
 * 算出这一轮要送哪几条：按记录顺序取未送达的正文，超过 `limit` 只保留**最近**的若干条
 * （较早的挤掉并报数，与 ADR-0015 的超限归档同一取向：宁可少送，也不无限刷屏）。
 */
export function planCatchUp(
  entries: readonly EntryLike[],
  state: UndeliveredState,
  limit: number = CATCHUP_LIMIT,
): CatchUpPlan {
  // 顺序以**会话条目的先后**为准，不用记录时间：多个未认领 run 可能落在同一毫秒，
  // 那时按时间排会把「第 10 条」排到「第 2 条」前面（entryId 的字典序）。
  const byId = new Map<string, { text: string; index: number }>();
  entries.forEach((entry, index) => {
    if (entry?.type !== "message" || typeof entry.id !== "string") return;
    if (entry.message?.role !== "assistant") return;
    const text = messageText(entry.message.content).trim();
    if (text) byId.set(entry.id, { text, index });
  });
  const found: Array<UndeliveredItem & { index: number }> = [];
  const missingIds: string[] = [];
  for (const mark of pendingMarks(state)) {
    const hit = byId.get(mark.entryId);
    if (!hit) {
      missingIds.push(mark.entryId);
      continue;
    }
    found.push({ entryId: mark.entryId, at: mark.at, text: hit.text, index: hit.index });
  }
  found.sort((a, b) => a.index - b.index);
  const items: UndeliveredItem[] = found.map(({ entryId, at, text }) => ({ entryId, at, text }));
  if (limit <= 0 || items.length <= limit) {
    return { items, droppedIds: [], missingIds };
  }
  const droppedIds = items.slice(0, items.length - limit).map((i) => i.entryId);
  return { items: items.slice(items.length - limit), droppedIds, missingIds };
}
