# 微信桥

把微信（iLink Bot）与 pi agent 桥接起来的 pi-agent 扩展——微信用户在手机上跟 pi 聊天，pi 的回复发回微信。

## 术语

**Turn（轮次）**：
一次交由 pi agent 处理的微信逻辑消息，不等于单个入站报文。微信会话操作不产生 Turn。
_Avoid_: message, prompt, request

**Active turn（活动轮次）**：
pi 当前正在处理的轮次。同一时刻至多一个。
_Avoid_: current turn, in-flight message

**Queued turn（排队轮次）**：
pi 忙时到达、按到达顺序等待处理的轮次。
_Avoid_: backlog, pending message

**Busy / Idle（忙 / 空闲）**：
pi 是否正在处理轮次。只有空闲时才把新轮次交给 pi，否则排队。
_Avoid_: occupied, running

**Abort（中止）**：
在运行中途取消活动轮次，由用户发送「stop」/「esc」消息触发（二者等价）。被中止的轮次不回复；命令到达时已排队的轮次折叠进下一条普通消息作为历史上下文，尚未归组的报文不受影响。[ADR-0021](docs/adr/0021-wechat-session-switch-boundary.md) 若采纳，折叠内容只跟随同一会话的下一条普通正文。
_Avoid_: cancel, kill, interrupt

**Stall（停滞）**：
活动轮次处理中，自最后一次活动事件（消息 / 工具更新）起超过「不活跃超时」阈值仍未恢复进展的状态。可能由无超时的挂起脚本、等待 TUI 权限确认、或模型长时间无输出造成。
_Avoid_: stuck, hang, frozen

**Inactivity timeout（不活跃超时）**：
以「距最后一次活动事件时长」为判据的超时机制；触发后向微信发送一次提示（附最新回复文本），不自动中止轮次。每轮至多通知一次。
_Avoid_: wall-clock timeout, deadline, watchdog

**微信可恢复列表**：
微信端允许通过 `/resume` 切入的 pi 会话列表，最多五个，当前会话在列表中时也占一个名额。它不是 pi 的全局会话历史，也不是轮次队列。长期未活跃的会话会被过期淘汰移出（[ADR-0025](docs/adr/0025-wechat-roster-expiry.md)）。

**Archive（会话归档）**：
将当前会话从微信可恢复列表移除，使它不能再从该列表选回；不删除 pi 原始会话及其历史。与离线积压转存无关。

**微信会话操作**：
用户在微信中用命令、数字回复完成的会话管理交互（`/resume`、`/archive`、`/history` 及其数字选项）。操作输入、选项提示和切换分隔通知不属于 pi 对话历史，也不是 Turn。

**会话检索（History search）**：
微信端 `/history` 用一句话在当前工作目录的历史会话里按内容找会话，给出最多 5 条候选。它与**微信可恢复名单**是两个东西：名单是「微信允许切到哪些会话」的名额（最多 5 个），检索的范围是「当前目录、且会话头 cwd 也等于当前 cwd 的未归档会话」（同目录里可能躺着别的工作目录创建的会话，pi 的 resume 会在会话自己的目录恢复，切过去等于换掉桥的工作目录，故排除；头里 cwd 为空的老会话视为同目录）；检索本身不改变名单，只有用户回了候选编号、真的切过去，才在交接记账时调整名单（满额则挤位）。已归档的会话不进候选。
_Avoid_: 全文搜索, 搜索历史消息

**挤位（Eviction）**：
名单满 5 个时，为了让检索切入的目标能入列，把「最久未访问且不是当前会话」的一条从名单里顶掉。这是**检索切入特有的例外**，不改变「`/new` 满额不自动淘汰」的原则；被挤掉的会话退出微信可恢复名单（pi 原始会话与历史仍在），且同样不进 `archived`，仍可被之后的检索再次纳入。
_Avoid_: 淘汰（仅作「不自动淘汰」原则的引用时除外）, 挤出名单

**过期淘汰（Expiry）**：
把长期未活跃的会话从微信可恢复列表移除，腾出名额；不删除 pi 会话文件与历史，也不进归档，之后仍可由 `/history` 检索回来。判据是 `max(最近访问, 会话文件 mtime)`——本地打开会话也算活跃；菜单排序仍按**最近访问**，这个判据只用于淘汰（[ADR-0025](docs/adr/0025-wechat-roster-expiry.md)）。
_Avoid_: 清扫、清理（指交互动作时可说「清理名单」，指机制时用过期淘汰）、自动归档

**命中片段（Snippet）**：
会话检索候选行下方那句 ≤30 字的原文摘录，取首个命中处前后，用来解释「为什么它被搜出来」。它只发给发起检索的同一个微信用户，不写入日志。

**切换分隔通知（Switch separator）**：
切入成功后微信单独收到的一条提示：首行 `=== 会话已切换 ===`，第二行 `已切换到：<会话名>`，随后是目标会话最近一问一答（`Q: …` / `FINAL A: …`）。回执只供用户接着聊，不进 pi 对话历史；取不到历史时只发前两行。
_Avoid_: 欢迎语, 开场白

**微信文字选项**：
桥在微信发出的一组选项及其当前可接受的纯数字编号（`/resume`、`/history`、归档确认与去向共用同一套）。普通选择遇到未命中编号的输入时结束选择，输入回到正常路由；必选步骤遇到未命中编号的输入时重发选项。命中编号但目标失效仍是会话操作，不产生 Turn。

**归档后去向选择**：
归档确认后，用户在微信中选择恢复另一个会话或新建会话的必选步骤。新建固定为 `5`；重新连接后仍需选择，但必须先收到最新选项，之后只按最新展示的编号解释。

**最近访问（微信会话）**：
该会话最近发生正式微信对话或成功从微信切入的时间；仅查看可恢复列表不算访问。

**Passthrough（命令穿透）**：
微信端输入的命令由桥执行的过程。原生命令由桥重实现其微信行为；插件命令（skill / prompt / 扩展命令）经 pi 展开或调度执行。
_Avoid_: forward, proxy, relay

**Native command（原生命令）**：
桥针对 pi 原生能力重实现、可在微信端直接执行的命令：stop/esc、compact、reload、new、status、help、把未送达回复补发出来的 refresh（[ADR-0026](docs/adr/0026-undelivered-reply-catchup.md)），以及会话导航的 resume / archive / history（[ADR-0018](docs/adr/0018-wechat-session-navigation.md)）。`/reload` 经内部命令代理到 pi 的 `ctx.reload()`（[ADR-0007](docs/adr/0007-command-passthrough.md) 事后补充），不是把该文本送给模型。
_Avoid_: builtin command, bridge command

**Exempt command（豁免命令）**：
始终可用、不可在 `/wechat-setting` 中关闭的桥命令：stop/esc、compact、reload、new、resume、archive、history，共七条（[ADR-0007 事后补充](docs/adr/0007-command-passthrough.md)；以代码 `exempt: true` 为准）。
_Avoid_: always-on, protected command

**Setting（设置）**：
`/wechat-setting` 面板中可配置的**非命令**项：不活跃超时阈值、名单过期淘汰窗口（`rosterTtlDays`，0 = 关闭）。只在面板里配置，不作为微信端命令输入；与 Command 相对。
_Avoid_: option, preference, config item

**Welcome message（欢迎语）**：
每次（重）连接后，授权发送者首条入站消息触发的一次性 `/help` 回发；同一连接期内该用户至多收到一次。用于规避「无 context_token 无法主动推送」的平台限制。由会话替换交接（`/resume`、`/archive` 去向、`/new`）引起的重连不算「重连」，不补发（[ADR-0009](docs/adr/0009-help-user-facing.md) 事后补充）。
_Avoid_: greeting, onboarding message

**Sender allowlist（发送者白名单）**：
桥入口的鉴权策略：只有白名单内的 wxid 能触发轮次，其余默认拒绝。当前至多一个 wxid（即授权发送者）。
_Avoid_: whitelist, authorized list

**Pairing（配对）**：
白名单为空时，首个发消息的 wxid 被授权为授权发送者的过程；配对成功即持久化该 wxid，此后白名单锁定，不再自动配对。
_Avoid_: bind, enroll

**Durable admission（持久准入）**：
文本轮次交给 pi 前先把「已收」记录原子落盘，崩溃恢复后据此回放未结算轮次。与 Settle 相对。
_Avoid_: checkpoint, ack

**Settle（结算）**：
轮次回复成功发出后把「已完成」落盘，使其在崩溃回放中被排除；未结算轮次回放时重新处理（至少一次语义）。
_Avoid_: commit, confirm

**Journal（准入日志）**：
append-only 的准入/结算记录文件，崩溃恢复回放的权威来源。
_Avoid_: WAL, log file

**Replay（回放）**：
崩溃恢复后把 Journal 中符合回放条件的未结算文本轮次重新交给 pi，语义为至少一次。[ADR-0021](docs/adr/0021-wechat-session-switch-boundary.md) 若采纳，还须通过会话归属和切换通知闸门检查。
_Avoid_: 仿真, resume, 重放消息

**Split batch（拆包批次）**：
平台因单条消息长度上限（微信约 6000 字符）把**一条**逻辑消息拆成的若干条入站报文。合并后仍是一个 Turn、一次回复。
_Avoid_: merged message, 分段消息（「归组」是上位概念，见 Grouping 词条）

**SDK delivery batch（SDK 投递批次）**：
一次平台拉取结果中的报文交付集合。一个投递批次可包含多个逻辑消息；同一拆包批次也可横跨相邻投递批次。

**Backlog（离线积压）**：
桥未连接期间平台保留、重连后（含会话过期重登清空游标）一次投回的历史报文。在时间上与实时消息可区分（报文创建时间远早于当前）。与「补发（Catch-up）」不是一件事：后者是把未送达的模型正文送出站（[ADR-0026](docs/adr/0026-undelivered-reply-catchup.md)），前者是入站重投。
_Avoid_: 补发（指 Backlog 重投时；未送达补发见 Catch-up）, 漏消息, 历史消息

**Grouping（归组）**：
把「入站报文」映射成「逻辑消息」的那一步，是 Split batch 与 Backlog 两个判据的共同上位概念（代码里的 `InboundGroups` / `GroupedMessage`）。它**不是**一条语义捷径——不允许在这里做任何「合并成一条回复」的妥协，那由 Split batch 判据单独决定。
_Avoid_: message group, merged message, batching（指代具体术语时用 Split batch / Backlog）

**Duplicate（重投重复）**：
同一个 `client_id` 被投递两次的入站报文（游标未落盘、重登清空游标、或 journal 回放与平台重投撞车）。按报文身份丢弃，不按文本相似度判断。
_Avoid_: 重复消息, 冗余消息

**Origin（来源）**：
一条消息文本的作者归属，五值：本地输入 / 渠道输入 / 模型回复 / 桥通知 / 未知（`unknown`，compaction 续跑、自动重试等拿不到 claim 的 run）。判定依据是「谁 claim 了这次 run」或「谁产生了这条文本」，**绝不依据文本内容**。
_Avoid_: 来源前缀, isWechatPrompt, 消息类型

**Presentation（呈现）**：
给人和模型看的可读标记，形如 `[wechat] ` / `[bridge] ` 的纯文本前缀。只用于呈现，**永不用作来源判定依据**。
_Avoid_: 前缀判定, 标签识别

**Bridge notice（桥通知）**：
桥自身产生的中间信息（超时提醒、积压转存、发送失败、连接与会话状态），既非用户输入也非模型回复。呈现为 `[bridge] ` 前缀。
_Avoid_: 系统消息, 工具消息, 提示

**Remote exemption（远端豁免）**：
pi 以 `--unattended-confirm` 启动授予许可后，远端通道（微信桥）用 `arm(owner)` 占用的一种模式；
生效期间 selector 的确认对话框不弹框，改按调用点声明的默认值放行（未声明则取消）。
通道断开即 `disarm()`，立刻恢复人工确认。
_Avoid_: auto-confirm, skip-all, yolo mode

**未送达回复（Undelivered reply）**：
模型在某个轮次里产出的最后一条正文，但那个轮次不是由微信入站派生的（委派结果回流、其他扩展唤醒等）。桥会先尝试主动推送；推不成功才进入待补发队列。身份由 pi 会话条目的 id 界定，不另存正文副本。
_Avoid_: 丢失的消息、漏发的消息、未读消息

**主动推送（Push）**：
未送达回复产生后，桥不经用户任何操作、直接用缓存的 `context_token` 把它送到微信（[ADR-0026](docs/adr/0026-undelivered-reply-catchup.md)）。推不成功即转为待补发。
_Avoid_: 主动发消息、定时推送（没有定时器）

**补发（Catch-up）**：
把**推送失败**的未送达回复按时间顺序送到微信，触发点是任一入站报文处理之前，或用户发 `/refresh`。它不是某条逻辑消息的回复，因此不受「回复数 = 逻辑消息数」约束。
_Avoid_: 重发、重播、补推

**Confirm gate（确认闸门）**：
selector 暴露的通道无关弱桥接 `globalThis.__confirmGateApi`（`hasLicense` / `isArmed` / `arm`）。
本仓库只读它判断「现在能不能安全地发起 `/new`」，不依赖 `@zenone/pi-selector` 包。
确认接口未发布（`confirmGateAbsent`）才允许无闸门替换；已发布的接口必须是 `armed`，
探测异常不视为缺失。无闸门时，改由 pi 的 `ui_prompt_start/end` 观测第三方守卫是否弹框
（[ADR-0024](docs/adr/0024-decouple-session-replace-from-confirm-gate.md)）。
_Avoid_: selector API, dialog hook
