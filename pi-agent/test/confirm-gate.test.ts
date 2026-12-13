import { afterEach, describe, expect, it, vi } from "vitest";
import {
	confirmGateAbsent,
	confirmGateLastError,
	confirmGateMode,
} from "../src/confirm-gate.js";

type Holder = { __noAgentConfirmApi?: unknown };

function installApi(api: Record<string, unknown>): void {
	(globalThis as Holder).__noAgentConfirmApi = api;
}

afterEach(() => {
	delete (globalThis as Holder).__noAgentConfirmApi;
});

describe("免确认模式弱桥接（ADR-0150 D7）", () => {
	it("接口缺失 → off，且能区分「没装」与「装了没开」", () => {
		expect(confirmGateMode()).toBe("off");
		expect(confirmGateAbsent()).toBe(true);

		installApi({ isEnabled: () => false });
		expect(confirmGateMode()).toBe("off");
		expect(confirmGateAbsent()).toBe(false);
	});

	it("isEnabled 为真 → on", () => {
		installApi({ isEnabled: () => true });
		expect(confirmGateMode()).toBe("on");
	});

	it("形状不符（旧版接口）→ 归为 off 并记下探测异常", () => {
		installApi({ isArmed: () => true, arm: () => () => {} });
		expect(confirmGateMode()).toBe("off");
		expect(confirmGateLastError()).toContain("Invalid no-agent confirm API");
	});

	it("探测抛错 → off，且异常可被调用方读到（用于区分「没带参数」与「接口坏了」）", () => {
		installApi({
			isEnabled: () => {
				throw new Error("This extension ctx is stale after session replacement or reload.");
			},
		});
		expect(confirmGateMode()).toBe("off");
		expect(confirmGateLastError()).toContain("stale");
	});

	it("读取方法本身抛错（getter）也不抛出：仍返回 off", () => {
		installApi({
			get isEnabled() {
				throw new Error("Cannot read gate");
			},
		});
		expect(() => confirmGateMode()).not.toThrow();
		expect(confirmGateMode()).toBe("off");
		expect(confirmGateLastError()).toContain("Cannot read gate");
	});

	it("状态探测不缓存（每次都问 selector，避免读到陈旧结论）", () => {
		const isEnabled = vi.fn(() => true);
		installApi({ isEnabled });
		expect(confirmGateMode()).toBe("on");
		expect(confirmGateMode()).toBe("on");
		expect(isEnabled).toHaveBeenCalledTimes(2);
	});
});
