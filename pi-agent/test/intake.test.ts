import { describe, expect, it, vi } from "vitest";
import { recordTurnSettlement } from "../src/intake.js";

describe("Turn 结算记账", () => {
  it("没有 Journal 记录的 Turn 仍排队写去重键", () => {
    const persistClientIds = vi.fn();
    const journal = { settle: vi.fn() };

    expect(recordTurnSettlement({ clientIds: ["packet"] }, persistClientIds, journal))
      .toBeUndefined();
    expect(persistClientIds).toHaveBeenCalledExactlyOnceWith(["packet"]);
    expect(journal.settle).not.toHaveBeenCalled();
  });

  it.each([true, false])("先排队写去重键，再透传 Journal 结算结果 %s", async (saved) => {
    const persistClientIds = vi.fn();
    const journal = {
      settle: vi.fn(async (_turnId: string) => {
        expect(persistClientIds).toHaveBeenCalledExactlyOnceWith(["first", "second"]);
        return saved;
      }),
    };

    const result = recordTurnSettlement(
      { turnId: "turn", clientIds: ["first", "second"] },
      persistClientIds,
      journal,
    );

    expect(journal.settle).toHaveBeenCalledExactlyOnceWith("turn");
    await expect(result).resolves.toBe(saved);
  });
});
