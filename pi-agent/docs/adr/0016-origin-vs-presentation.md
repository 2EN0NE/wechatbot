# 消息来源与呈现分离：五值 Origin，以及 `[tag]` 纯文本前缀

- Status: accepted
- 状态：加标签判据的适用面被 [ADR-0026](0026-undelivered-reply-catchup.md) 的 D4 收窄（2026-12-13）——作者是模型、用户没主动索取的补发正文不加 `[bridge] `；其余通知判据不变。

病根是同一个字符串 `[wechat]` 在干两件互相污染的事：让 TUI 里的记录看得出这条用户消息来自微信（呈现），以及拿它当「这次 run 来自微信」的证据（`isWechatPrompt(prompt)` 的判定）。后者必然出错——用户粘一段以 `[wechat]` 开头的文本就会被误判成渠道输入。因此把两者拆成两个概念，并规定呈现永不用于判定。

**Origin（来源）五值**：本地输入 / 渠道输入 / 模型回复 / 桥通知 / 未知。「谁作者」是唯一问题，与文本内容无关。
（`unknown` 不是第五种作者，而是「判定不出来」的第一类值——拿不到 claim 的 run 归它，绝不退回去猜文本。）

**判定只能靠 claim，不能靠事件字段。** pi 1.4 的 `before_agent_start` 事件没有来源字段，只有 `messageType: "user" | "custom"` 与 `prompt`；`input` 事件的 `source` 也救不了——`AgentSession.sendUserMessage` 硬编码 `source: "extension"`（`dist/core/agent-session.js:2047/2853`，1.6.0），而「extension」同时涵盖本桥和任何别的扩展的派发，无法区分「是我们派发的」。所以桥在 `sendUserMessage` 前预占 claim，只接受来源为 `extension` 且匹配在途输入的事件，再由 `before_agent_start` 确认 run。正文比较只用于关联这次在途派发，不识别任何文本前缀。本地输入不消费渠道 claim；未确认、超时的派发不能接收本地回复。匹配到对应 `input` 不等于轮次开始；若 pi 正忙于启动（如启动前压缩），桥继续等待 `before_agent_start`，不因 5 秒检查点撤销该 claim。若 pi 仍空闲且没有开始，才按未确认处理。compaction 续跑与自动重试沿用已确认的 turn 归属，不用 `activeTurn` 预占来猜测。

**Presentation（呈现）= `[tag] ` 纯文本前缀，两侧同一套语法**：TUI 里渠道输入沿用 `[wechat] `；桥通知两侧统一用 `[bridge] `；模型回复与本地输入无前缀。刻意**不引入** `pi.registerMessageRenderer`：pi 确实支持按 `customType` 定制 TUI 渲染，但需求的「样式」就是 `[wechat]` 这种纯文本标记，两侧一致的语法优先于 TUI 专用的美化，也少一层 theme 依赖。

**加标签的判据是「用户没问就来的」，不是「所有桥产生的」**：超时提醒、积压转存通知、发送失败、附件发送失败、`/new` 进度回执、欢迎语加 `[bridge] `；用户主动请求的输出（`/status`、`/help`、`/compact` 回执）不加——他知道是自己问的，标签的价值是提示意外，不是标注作者。按此判据改动的调用点约 6 处，而非全部 20 余处。

**一个必须承认的能力边界**：pi 的 user message 渲染是全局的，没有 per-message 样式钩子（`UserMessageComponent` 不可按条定制）。所以 TUI 里「渠道输入」只能靠 `[wechat] ` 前缀区分，做不到真样式；桥通知走 `customType` 时本可样式化，但按上一条决定也不做。

**文案集中在新模块 `src/origin.ts`**（纯逻辑：Origin 枚举、前缀常量、通知文案模板），调用点只传结构化参数。理由是把「以后还会有别的工具中间信息」这类增长收在一处，而不是让它散落成 20 个内联模板字符串。这条对**两侧**都成立：积压转存的 TUI 正文（`backlogTransferredToTui`）和微信侧回执（`backlogOverflow`）是同一件事的两面，都放在 `bridgeNotices` 里，改口径时不会漏掉另一半；调用点只负责拼脱敏后的摘要行。

代价：呈现前缀会随 prompt 一起进模型上下文，含义必须在 system prompt 里维护（现有后缀已说明 `[wechat]` 的含义，需补 `[bridge]`）。若将来给某个渠道接上「真正的富样式」（例如 Telegram 的 HTML 实体），应当扩展呈现层而不是往 Origin 里加值。

**时间行（呈现层的延伸）的节流边界**：`[YYYY-MM-DD HH:mm:ss ±HH:MM]` 紧随 `[wechat] ` 前缀，按会话 60 秒节流（墙钟判节流、平台时间写文案）。已知边界：一次重连投回的积压是连续派发的，所以**只有第一条带时间行**，其余 19 条落在同一个节流窗口里——这与「让模型知道这是几小时前发的」部分相符，是刻意接受的代价（否则只能取消节流，让闲聊连发每句都挂时间）。要改这个取舍，先改本节。

## 事后补充（2026-11-24）：落地判据

用 [`test/index.test.ts`](../../test/index.test.ts) 验证本地输入不消费渠道 claim、失效 claim 不接走下一次本地回复；用 [`test/origin.test.ts`](../../test/origin.test.ts) 验证桥通知的前缀规则。若 [ADR-0020](0020-wechat-text-options.md) 与 [ADR-0021](0021-wechat-session-switch-boundary.md) 获采纳，微信会话操作和分隔通知仍在渠道内处理；呈现规则不是把它们写入 pi 历史的依据。
