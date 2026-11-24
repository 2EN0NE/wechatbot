# 目标 pi API：@earendil-works/pi-coding-agent（peer `"*"`）

- Status: accepted

桥面向 `@earendil-works/pi-coding-agent`——pi 当前线，本机运行时 1.6.0。原 `@mariozechner/pi-coding-agent` 已废弃，org 迁移到 `@earendil-works`。peer 依赖声明为 `"*"`（pi 自带并注入、扩展不打包，见 `docs/packages.md` 的 Dependencies 节）。

用到的每个 API 都已在 1.6.0 核实存在（`npm run typecheck` 在 1.6.0 类型上通过）：`ctx.isIdle` / `ctx.abort` / `ctx.compact` / `ctx.getContextUsage`、`sessionManager.getEntries`、`modelRegistry.isUsingOAuth`、`ui.theme.fg`、`registerTool` / `registerCommand` / `sendUserMessage`、所有生命周期事件，以及 `AgentMessage.stopReason` / `errorMessage` / `usage`。

typebox 同理：pi 自带 `typebox`（不是 `@sinclair/typebox`）。工具参数 schema 从 `typebox` 导入，并以 `"*"` 声明为 peer 依赖。

## 事后补充（2026-11-24）：兼容边界与验证

`"*"` 不承诺所有 pi 版本兼容。由宿主提供依赖而不是随扩展打包，代价是 pi 改变 API 或生命周期时，扩展必须重新验证。正文的 1.6.0 是当前验证版本，不是兼容下限（下限仍由 `"*"` 表达的不承诺兜底）；[ADR-0014](0014-remote-confirm-exemption.md) 记录了 pi 1.4 的旧上下文失效与命令上下文限制。升级时运行 `npm run typecheck` 与桥接回归，并用目标 pi 版本加载扩展，验证一次微信 `/new` 完成重连后还能再次执行。
