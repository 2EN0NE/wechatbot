# /new 命令依赖 ctx.newSession()，扩展实例重建后桥通过模块级标志自动重连

- Status: accepted

微信侧 `/new` 的语义是「开启新话题、清空上下文」。pi 扩展 API 没有轻量的清空上下文方法：`ctx.compact()` 只是压缩（保留摘要），唯一真正的「新会话」入口是 `ctx.newSession()`。它只存在于 `ExtensionCommandContext`（session 控制方法仅在用户发起的命令中安全），因此 `dispatchMessage` 的 ctx 参数类型从 `ExtensionContext` 提升为 `ExtensionCommandContext`。

关键副作用：`newSession()` 会重建扩展实例——旧实例触发 `session_shutdown`（我们的 handler 会 `shutdownBot()` 停掉微信连接）、新实例触发 `session_start`。如果直接调用，桥会断开且需要手动重新 `/wechat` 扫码。

决策：桥的状态（bot 连接）不需要跨实例移交；新实例在 `session_start` 时若检测到模块级标志 `restartAfterReplace`，就调用同一个 `startWechat` 登录流程。SDK 的 `auth.login({force:false})` 会用 `storage:"file"` 持久化的凭证免扫码恢复（SDK 文档明确「try stored credentials first, fall back to QR flow」），因此用户无感。`/new` 的确认消息通过模块级 `pendingAck` 延迟到重连成功后发送（`newSession` 返回时旧实例的 bot 已停，直接回复会静默失败）。

不做的事：不在 `session_shutdown` 里保留 bot 对象跨实例移交——事件回调绑定旧闭包、旧 ctx 已 stale，风险远大于「短暂断开 + 免扫码重连」。

## 事后补充（2026-11-24）：现行交接与提案边界

[ADR-0014](0014-remote-confirm-exemption.md) 的「补充 2」「补充 3」是命令上下文取得方式的现行依据：由内部命令取得新鲜的 `ExtensionCommandContext`；消息回调不保留命令上下文，派发后不再访问旧上下文。因此正文「`dispatchMessage` 的 ctx 参数提升为 `ExtensionCommandContext`」已被 ADR-0014 补充 2 收敛为 `ExtensionContext`，不得据此要求消息回调拿命令上下文。豁免未生效时拒绝替换，取消时清理重连标志与回执。回归见 [`test/index.test.ts`](../../test/index.test.ts) 的远端豁免和旧上下文用例。

[ADR-0019](0019-wechat-workspace-auto-connect.md) 的凭证限制针对工作目录启动时的自动连接，不等同于本文的会话替换重连。[ADR-0021](0021-wechat-session-switch-boundary.md) 若获采纳，分隔通知及放行条件以该条为准，不把本文的 `pendingAck` 当作可跨进程恢复的通知闸门。
