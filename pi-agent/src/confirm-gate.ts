/**
 * 免确认模式弱桥接（本仓 ADR-0014，对接 nano-pi-agent-creator 的 ADR-0150）
 *
 * `@zenone/pi-selector` 在扩展工厂期把**只读**接口挂到 `globalThis.__noAgentConfirmApi`。
 * 本仓库不依赖该包（跨仓库解耦，同 ADR-0028 的弱桥接形态），只按鸭子类型读取。
 *
 * 单段生效（ADR-0150 D2）：启动命令带 `--no-agent-confirm` 即生效，通道既**开不了**也
 * **关不掉**它。因此这里只回答一个问题——「我此刻发起的 `/new` 会不会被 TUI 确认挡住」：
 *
 *   off — 接口不存在，或本机未带 flag
 *   on  — 生效期：任何扩展的询问类对话框都会立即返回
 *
 * fail-soft：接口缺失、形状不符、探测抛错一律当 off，绝不抛错（连接流程不能因此失败）。
 */

export type ConfirmGateMode = "off" | "on";

/** 与 selector 侧 `NoAgentConfirmApi` 同形（只读，无 arm / disarm） */
export interface NoAgentConfirmApi {
	isEnabled(): boolean;
}

/** 仅在上次状态探测确认接口未发布时为真，不把探测失败等同于缺失。 */
export function confirmGateAbsent(): boolean {
	return lastProbeAbsent;
}

let lastProbeError: string | undefined;
let lastProbeAbsent = false;

/** 最近一次探测失败的异常信息（诊断用，不参与状态判定）。 */
export function confirmGateLastError(): string | undefined {
	return lastProbeError;
}

function readApi(): NoAgentConfirmApi | undefined {
	const holder = globalThis as { __noAgentConfirmApi?: unknown };
	const candidate = holder.__noAgentConfirmApi;
	if (candidate === undefined) return undefined;
	if (!candidate || typeof candidate !== "object") {
		throw new TypeError("Invalid no-agent confirm API");
	}

	// 鸭子类型校验：只认必需方法，避免读到旧版/残缺实现后 method is not a function。
	const api = candidate as Partial<NoAgentConfirmApi>;
	if (typeof api.isEnabled !== "function") {
		throw new TypeError("Invalid no-agent confirm API");
	}
	return candidate as NoAgentConfirmApi;
}

/** 当前是否生效。接口不可用统一归为 `off`。 */
export function confirmGateMode(): ConfirmGateMode {
	lastProbeAbsent = false;
	try {
		const api = readApi();
		lastProbeAbsent = api === undefined;
		// 接口缺失是「确定的结论」：顺手清掉上一次探测的陈旧异常，
		// 否则拒绝回执会把「没带 --no-agent-confirm」误报成接口实现抛错。
		if (!api) {
			lastProbeError = undefined;
			return "off";
		}
		const enabled = api.isEnabled();
		lastProbeError = undefined;
		return enabled ? "on" : "off";
	} catch (e) {
		// 状态判定只用于提示与自检，绝不能因此打断桥接流程。
		lastProbeError = e instanceof Error ? e.message : String(e);
		return "off";
	}
}
