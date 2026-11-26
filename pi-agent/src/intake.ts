import type { WechatTurn } from "./bridge-state.js";
import type { Journal } from "./journal.js";

/** 先排队写去重键，不等待落盘；仅有持久准入记录的 Turn 才结算 Journal。 */
export function recordTurnSettlement(
  turn: Pick<WechatTurn, "clientIds" | "turnId">,
  persistClientIds: (ids: readonly string[]) => void,
  journal: Pick<Journal, "settle">,
): Promise<boolean> | undefined {
  persistClientIds(turn.clientIds ?? []);
  return turn.turnId ? journal.settle(turn.turnId) : undefined;
}
