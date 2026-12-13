# 26 — 未认领 run 的最后一条正文：先主动推送，失败才留作补发

- Status: accepted（2026-12-13）
- 相关：[ADR-0015 回复数 = 逻辑消息数](0015-reply-count-equals-logical-messages.md)（本条**不违反**它，理由见 D3）、[ADR-0016 来源与呈现](0016-origin-vs-presentation.md)（`unknown` 来源的 run 第一次有了去处）、[ADR-0007 命令穿透](0007-command-passthrough.md)（`/refresh` 是原生命令）、[ADR-0018 会话导航](0018-wechat-session-navigation.md)（命令清单）

## 背景

微信侧有一条稳定复现的观感：让微信 agent 委派任务给另一个 agent 时，桥会把「已委派」那句送到手机，
但**委派完成后的结果那句永远收不到**。代码上这条链是完整可查的：

1. 桥对**已认领**的 run 只在 `agent_settled` 发一条正文，且取**最后一条 assistant 消息**
   （`index.ts` 的 `agent_end` → `lastEndSummary`；`bridge-state.ts` 的 `extractAssistantText`
   从后往前找）。同一次 run 里的中间叙述本来就不发。
2. **未认领 run 的正文被直接丢弃**：`settleRun` 里 `if (!turn || !accepted)` 只打一条 debug
   （`agent settled without an active WeChat turn`）就返回。
3. 委派结果回流的路径正好命中第 2 条：org 扩展的 `dispatch_task` 结果是以
   `customType: "org-inbox"` 的 **custom_message + `triggerTurn: true`** 注入（`org/index.ts`），
   它**不触发 pi 的 `input` 事件**；而桥的来源判定只认 `input` 里的 claim（ADR-0016）。
   claim 永远核销不了 ⇒ 那个 run 被判成「不是我们的」，正文丢掉。

真机日志佐证：`~/.pi/logs/wechat_*.log` 里 `reply sent` 全是 `outcome:"reply"`，
没有任何 `reply failed`，也没有「发送失败」通知——内容不是「发失败」，而是**根本没进入发送路径**。

这不是委派独有的问题。任何**不由微信入站派生**却能在这个 pi 会话里产出正文的 run 都落在同一坑里：
其他扩展唤醒、org 简报、后台任务回收。所以修法不能绑在 org 上。

## 实测依据（2026-12-13）

探针在仓外：`~/.pi/agent/wechat-push-probe/`，日志 `~/.pi/logs/wechat-push-probe_<日期>.log`。
**后续读数怎么补进来**：调度器把每个时间点的 `{label, deltaFromInboundSec, result, message_id}` 逐行追加到那份
日志，跑完再对照本表加一行即可；`doneLabels()` 只跳过「日志里已有同名 label」的点，所以补跑不会重复投递
——但**必须只有一个调度进程**（多开会在同一时刻齐发，见下表 t+2h 的插曲）。
它读 SDK 持久化的 `context_token` 直接调 `sendmessage`，不 `start()` 轮询、不写 storage，
不会和桥上的 poller 抢游标。每次尝试记录原始响应与 `errcode`。

推送链路本身（不是平台窗口）在 SDK 侧有两条用例兜底：无缓存 token 抛 `NoContextError`、有 token 时
`context_token` 与正文都真的进 `sendmessage` 请求体（`nodejs/tests/client-lifecycle.test.ts`）。

已测（距最近一次入站消息的时间差 → 结果）：

| 时间点 | 结果 | 真机收到 |
| - | - | - |
| t+14m39s | ok（`message_id`） | 是 |
| t+30m00s | ok（`message_id`） | 是 |
| t+1h00m00s | ok（`message_id`） | 未核对（只有 API 接受） |
| t+2h00m00s | ok（`message_id`） | 未核对（同一时刻重复发了三条，见下） |
| t+4h00m00s | ok（`message_id`） | **是**（用户手机实收） |
| 对照 control-bad-token | accepted（`message_id`） | **是** |
| 对照 control-empty-token | accepted（`message_id`） | **是** |
| t+8h00m00s | **error**：`ApiError` `-2 prepare failed`（HTTP 200，`ret: -2`） | 发送即失败，不存在送达 |

> 更正（2026-12-13）：上表 t+1h / t+2h 的「真机收到」原先写的是「是」，那是**没有依据的**——
> 用户当时只确认过 t+14m39s 与 t+30m00s 两条。已改为「未核对」，并把结论的支撑范围照此收缩。

t+2h 这一条是**是否该把推当作默认路径**的决策门（≥2h 才算「真实使用节奏下可用」）。目前的状态是：
**API 接受**这一半已过（t+2h 仍返回 `message_id`），**真机送达**这一半只验到 30 分钟。
决定照原判继续（推为默认路径 + 补发兜底），因为那个决定的结构性理由是「任何一次失败都落到补发层」，
不以窗口长度为前提；但「2 小时沉默后一定送达」这句话现在**没有证据**，不写。实测时的插曲：同一时间点连发三条，原因是我自己的探针
调度器被重复启动了三份（`doneLabels` 的「已探过」只在一个进程内生效）；数据本身有效（三条
同为 `delta = 7200s` 且均 ok），已收敛为单实例。

**「成功推送会不会给窗口续命」已有答案（不是推断）：不会。** 四次成功的推（t+15m / 30m / 1h / 2h）
响应体里**只有 `message_id`**，没有任何新 `context_token`：

```text
t+15m-first ok → response keys: ['message_id']   （t+30m / t+1h / t+2h 同）
```

也就是说 token 只会在**入站报文**里换新，推多少次都不延长有效期：探针的 `deltaFromInboundSec` 确实是
「最近一次入站至今」的忠实度量，不会被「推一次就自续命」污染。

但**别把这句读成「年龄决定成功率」**——见下面的阴性对照：「被接受」并不等于「token 有效」。所以
「入站沉默太久就别白试推送」这类优化**暂时不做**：它会基于一个尚未验证的前提（过期是失败主因）。

**旁证（独立于探针，来自真实使用日志）**：把 `~/.pi/logs/wechat_*.log` 里 295 组
「`message received` → 随后的 `reply sent`」的间隔统计出来，最长 **71.3 分钟**（中位 1.0 分钟）——
说明那条 token 在 1.19 小时后**仍被平台接受**（`reply sent` 是 API 的成功回执）。注意这条旁证同样只能
证到「被接受」——`accepted` 不等于「token 有效」，见本节的阴性对照。它能证明的是「1 小时级沉默后收发照常」，
不能单独证明「token 有效期 ≥ 71 分钟」。

**窗口已测出（2026-12-13 补记）**：沉默 **4 小时**时推成功且用户手机实收；沉默 **8 小时**时平台直接拒绝——
`ApiError`、`errcode: -2`、`errmsg: "prepare failed"`（HTTP 200）。所以窗口在 **4–8 小时之间**，静默 8 小时
之后「第一条推」是必然失败的。

这一条同时把对照实验的结论坐实：同刻发出的坏 token / 空 token 两条**都被接受且手机实收**，
说明平台**不看 `context_token` 内容**；8 小时那条失败与 token 无关，是会话侧的时间窗。
「token 有效期」这个提法在 `sendmessage` 路径上不成立，能测的只有「沉默多久之后推被拒」。

对本条的架构影响：默认路径仍是推，任何一次失败都落到补发层，所以**窗口长度不改变架构**；但现在这条
不是推断而是实测——真实使用节奏（隔夜）大概率落在窗外，**补发层是主路径的兜底，不是边角保险**。

## 决策

### D1 口径：一个 run 的「未送达回复」= 它最后一条 assistant 消息的文本

与已认领路径**同一把尺子**：`extractAssistantText` 从后往前取最后一条 assistant 文本。
中间叙述（「我先看一下」「派给 X 了」）不补发——用户要的是**回复人的最后一句**，
不是把 TUI 里的过程搬到手机。

### D2 标记落在 pi 会话文件里，不另起文件、不存正文副本

未认领 run 结算时，若同时满足：(a) `runOrigin !== "local-input"`；(b) 有正文；(c) 桥已连接——
则 `pi.appendEntry("wechat-undelivered", { entryId, at })`。

**「有授权发送者」只约束推送，不约束记录**：拿不到推送目标（用户还没配对过）时仍然写标记，
等用户下一次发消息由入站补发送出。反过来「不知道推给谁就不记」会在最需要兜底时把正文丢掉。

- **为什么用 pi custom entry**：标记天然跟着会话文件走。`/resume` 切走再切回、桥重启、进程崩溃后
  标记都还在，`ctx.sessionManager.getEntries()` 一次就同时拿到「哪条正文」与「谁没送」。
  独立文件要为每个会话维护分区与原子写（roster-store 那套重来一遍）；内存版一重启就丢，
  而且恰好丢在最需要它的时候。副作用要认下来：桥会往 pi 的历史文件里写自定义条目
  （`plannotator`、`preset-state` 已有先例），且条目 append-only——补发完成只能再追加一条
  `wechat-refreshed { ids }`，删不掉原标记。
- **为什么只存 `entryId` 不存正文**：正文权威在 pi。补发时按 id 从 `getEntries()` 取原文，
  不存在两份数据漂移的问题；compaction 只追加 summary、不删除既有 entry，所以 id 永远可取。
- **为什么要排除 `local-input`**：人在 TUI 前面，那段字他已经看过了，推到手机纯噪音。
  判定时机必须在 `settleRun`——只有那里还拿得到 `runOrigin`（D2 之后正文就只是文本了）。
- `entryId` 取该 assistant 消息所在 entry 的 `id`（`SessionEntryBase.id`，pi 的稳定主键）。

### D3 投递分两层：先试主动推送，失败才留作补发

**第一层（默认路径）**：未认领 run 结算、标记写入之后，**立即**用 `bot.send(userId, text)` 把这条
正文主动推给微信——用的是 SDK 缓存的 `context_token`（`nodejs/src/messaging/context.ts`，跨重启持久化）。
推成功即写 `wechat-refreshed { ids, via: "push" }`，与「已送达」等价，**用户什么都不用敲**。

**第二层（兜底）**：推送失败（token 过期、`NoContextError`、网络、平台拒绝…）时**标记保留**，
进入待补发队列，由两个触发点送出：

- 任一入站报文处理前——那一刻 `context_token` 必然新鲜，成功率最高；
- 用户发 `/refresh`——「我不想说话、只想看结果」的入口。

为什么是这个顺序：用户的心智是「结果应该自己到我手机上」。而 `/refresh` 要求用户**先知道**
有东西没发才去敲，可「不知道」正是原始症状（见「背景」）。真机已验证推这条路可行（见「实测依据」）。

为什么兜底层不能省：窗口长度是平台行为、无文档，推随时可能失败。没有兜底，失败就是静默丢失
——而那恰恰是本条要消灭的东西。

推送**不加 debounce / 聚合**：委派回流本身低频，聚合只会引入「什么时候该发」的计时器与边界判断；
本仓库的经验是不起定时器（[ADR-0025](0025-wechat-roster-expiry.md) D3 同理）。

推与补发**都不违反** ADR-0015 的「回复数 = 逻辑消息数」：那条不变量的内容是「用户发三条不同消息，
就得收到三次回复，不许按文本相似度合并或过滤」。推/补发不是某条逻辑消息的回复，它是
**把上一次 run 的回复补上**——一条逻辑消息对应的那次回复不受影响，总量只增不减。

### D4 逐条发送、不加前缀、上限复用 20 条

- 按时间顺序逐条 `bot.reply`；单条正文超 4000 字由 SDK 自动分块（`sender.ts` 的 `MAX_TEXT_LENGTH`）。
- **不加 `[bridge]` 前缀**：正文 origin 是「模型回复」，打上桥通知前缀等于谎报作者（ADR-0016）。
  ADR-0016 的加标签判据是「用户没问就来的桥**通知**」，补发的是模型正文，不是通知；
  补发**失败**或**截断**时才用 `[bridge]` 通知。
- 上限**复用 ADR-0015 已有的 20 条阈值**（不新造阈值）：超过就只补最近 20 条，并附一行
  `[bridge]` 说明「还有 N 条较早的未送达回复未发送（超过单次上限），再发 /refresh 会继续补发」。
  被挤掉的条目**不记账、仍在 pending 里**：下次 `/refresh`（或下一条入站）时较新的已经送达，
  它们自然成为最近的一批被送出，所以积压只会分批排空，不会丢。

### D5 幂等：送达（推或补）才清标记，失败保留

- 推成功 → 追加 `wechat-refreshed { ids, via: "push" }`；
- 补发成功 → 追加 `wechat-refreshed { ids, via: "catchup" }`；
- 推/补发失败 → **不写** `wechat-refreshed`，标记保留并继续 `pending`，下一次入站或 `/refresh` 重试；
  记 `undelivered push failed` / `undelivered flush failed`。
- 已被 `wechat-refreshed` 覆盖的 id 不再推也不重发（推与补共用同一份已送账单）；
  全部已送时 `/refresh` 回「没有未送达的回复」。
- 状态栏的 `+N pending` 因此专指「**推送没成功、待补发**」的条数——不是「未认领正文总数」。

### D6 `/refresh` 的命令属性

原生命令、**不豁免**、**默认开**（`UserConfig.commands` 里 `refresh: "on"`）。理由：它是救命入口，
默认关等于没做；但留在面板里可关，维持「非豁免命令一律可关」的一致性。豁免集不变，沿用现有七条
（stop/esc、compact、reload、new、resume、archive、history，见 `commands.ts` 的 `exempt: true`；
[ADR-0007](0007-command-passthrough.md) 事后补充逐次加入），`/refresh` 不在其中。

`/refresh` 不产生 Turn、不写 pi 对话历史（与会话操作一致）。它在**`/resume` 选单挂着时同样可用**：
待选状态只把「非选项的普通正文」当选项处理，原生命令一律结束选择后照常执行（ADR-0021 的既有行为）——
所以用户不必先退掉菜单才能取结果。回归见 `test/index.test.ts`「停在 /resume 选单时发 /refresh」，
变异：把待选时的非选项输入一律吞掉 → 用例红。若此刻有活动轮次，先补发已完成的
未送达正文，再附一行当前进度（复用已录的 `latestPartialText` 截断预览），不去打断 run。

## 不做的事

- **不做无兜底的推**：推是默认路径，但**任何**推送失败都必须落到待补发队列，不允许 `catch` 掉就算了。
  平台行为无文档（见「实测依据」），而**能被确认的失败来源**至少有本地无 `context_token`（SDK 抛
  `NoContextError`）与网络/平台错误两类；平台是否因 token 陈旧而拒收，恰恰是未测出来的那一项。
  所以这里不能写「失败是常态」——那是没有证据的断言。但兜底与「是否常见」无关：漏掉兜底，失败就等于
  静默丢失，这一条不依赖任何频率假设。
- **不给推送加重试定时器**：失败就等下一个自然时机（入站报文、或用户 `/refresh`），不做 backoff
  定时器——同上，本仓库不起定时器。
- **不把推扩散成「任何 run 都推」**：判据仍由 D2 的 `runOrigin !== "local-input"` 把住，
  TUI 本地工作产生的正文不会糊到手机上。
- **不让模型参与补发**：重述会引入改写与幻觉，还要一次模型调用。按 entry id 原样补发，
  零成本、可复现。
- **不给 `wechat-undelivered` 加「已读」**：微信侧没有已读回执，别造一个假信号。
- **不改已认领路径的发送时机**：它按 run 结算发一条是对的（ADR-0015），本次只补上「没人认领」的那一半。
- **不把补发内容写进 journal**：ADR-0011 的 journal 管的是入站准入/结算，补发是出站补救，
  两套记账混在一起会让回放语义变模糊。

## 后果与残余风险

- 委派结果能收到的前提是**桥与 pi 进程一直活着**：进程退出就没有 `agent_settled`，也就没有标记。
  若 org 结果在桥断开期间落到会话里，这次补发拿不到它——这是本方案的能力边界，不是 bug。
- 推成功时不多收任何消息——它就是那条结果。只有**推失败之后**的补发才会出现「一条入站消息收到
  两条起」（补发 + 本轮回复）；宁可多一段，也不要让你永远收不到结果。
- 推是主动打扰：手机可能在你不看的时刻响，一天委派十次就是十条主动消息。D3 刻意不做聚合，
  因为聚合要引入计时器与「什么时候该发」的边界——若以后觉得吵，先改本条 D3，而不是在实现里偷偷合并。
- 补发是逐条发的，长结果会被 SDK 分块成多条微信消息；这不是新问题（普通回复一样），
  但积压多条未送达时观感会更「刷」。
- 若某条未送达正文被后续对话覆盖了语义（例如用户已经手动问过同一件事），补发会显得重复。
  不做内容去重——按文本相似度去重会违反 ADR-0015 的方向。
- **入站补发会阻塞报文分发**：D3 选的顺序是「先补发、再处理本条」，而它跑在 SDK 的每条报文
  dispatch 里（`dispatchToHandlers` 逐条 `await`，处在轮询循环内）。积压 20 条时，用户这条消息
  与下一次 `getupdates` 都会被推迟到前几条发完为止（单条 HTTP 超时 15s，最坏情况到分钟级）。
  这是刻意接受的代价（宁可慢一拍，也要让结果先到），但排障时别把它误读成「卡住」。
- **正文已被裁剪的条目会永久丢**：标记的 entryId 在会话里找不到时，只能按已处理记账（否则
  永远挂在 pending 上），正文不可恢复。桥会发一条 `[bridge]` 说明（`undeliveredMissing`），
  不能沉默——沉默就等于对用户谎报「没有未送达」。

## 验证

纯逻辑（新增 `src/undelivered.ts`，与 `bridge-state.ts` 同属「纯逻辑、无 IO」层）：

1. 多条标记 + 部分已 refreshed → 只挑出剩余那几条，按时间顺序；
2. 超过 20 条 → 取最近 20 条并报出被丢弃的条数；
3. 标记里的 id 在 entries 里找不到（历史被裁剪）→ 跳过该条，不炸、不误发；
4. 空集合 → 返回「无未送达」。

桥接（`test/index.test.ts`）：

1. 未认领 run 有正文且 `runOrigin = unknown` → 写一条 `wechat-undelivered`，`preview` 脱敏到
   80 字以内（截断时附 `…`，实际最长 81 字符，与 `textPreviewFor` 的既有口径一致）；
2. 未认领 run 但 `runOrigin = local-input` → **不写**标记；
3. 有标记时收到任意入站正文 → 先补发（按原顺序），再走本轮 turn；
4. `/refresh`：有标记 → 逐条补发并写 `wechat-refreshed`；再发一次 → 回「没有未送达的回复」；
5. 补发失败（bot 抛错）→ 不写 `wechat-refreshed`，发一条 `[bridge]` 失败通知，下一次入站仍会重试；
6. 有活动轮次时 `/refresh` → 先补发已完成的，再附进度行，不打断 run；
7. 未认领 run 有正文且 `bot.send` 成功 → 写 `wechat-refreshed {via:"push"}`，状态栏无 `pending`，
   之后 `/refresh` 回「没有未送达的回复」；
8. 未认领 run 有正文但 `bot.send` 抛 `NoContextError` → 标记保留、状态栏 `+1 pending`、
   不写 `wechat-refreshed`，下一次入站补发成功并写 `via:"catchup"`；
9. 同一 id 先推成功后，入站补发**不得**再发一遍（推与补共用同一份已送账单，D5）；
10. 未认领 run **没产出正文**（只跑工具调用）→ 不写标记、不推送，即使会话里上一条 assistant
    正文是已经回过的内容（否则用户会收到一条重复回复，见修订记录同日 D1 条）。

可观测（日志判据，用于真机排障）：

- `undelivered recorded {"entryId":"…","preview":"≤80 字（截断附 …）"}`
- `undelivered flushed {"count":N,"trigger":"inbound"|"refresh"}`
- `undelivered flush failed {"error":"…"}`
- `undelivered skipped — run produced no assistant text`（本次 run 无正文，不上未送达）
- 状态栏：有未送达（且推送未成功）时在 `connected` / `processing` 后显示 `+N pending`
  （与既有 `+N queued` 同风格；切会话后按新会话的标记重算）。

真机 UAT：从微信委派一次 → 手机上**不发任何消息**等结果 → 等 pi 端出现结果正文后，任发一条
「在吗」，应先收到委派结果、再收到对「在吗」的回复；再单独验 `/refresh`（重复发一次应回
「没有未送达的回复」）。

## 修订记录

- 2026-12-13 豁免集表述更正：draft 曾写「豁免名单继续只有 stop / compact / new」，漏了
  [ADR-0007](0007-command-passthrough.md) 事后补充已多次扩充的（`resume` / `archive` / `reload`）与
  `/history`；现已改为按代码 `exempt: true` 的**七条**，`pi-agent/CONTEXT.md` 的 Exempt command 词条同步改正。
  D6 的决定本身（`/refresh` 不豁免、默认开）不变。
- 2026-12-13 与 [ADR-0007](0007-command-passthrough.md) / [ADR-0016](0016-origin-vs-presentation.md) 的指路已落地：
  两文件各追加一行状态（窄例外，纯追加、不改决策句），分别记「例外集被本条 D6 扩展」与
  「判据适用面被本条 D4 收窄」。D4 的加标签口径以 0016 同段「模型回复与本地输入无前缀」为根据：
  「用户没问就来的」是给**桥生成的通知**立的判据，补发正文的 Origin 是模型回复。
- 2026-12-13 **方向反转（真机验证后）**：draft 原为「只做拉取 + 入站时刻补发」，把主动推列为
  「不做的事」。真机确认 `bot.send` 在 t+14m39s 与 t+30m 两次尝试中均送达（见「实测依据」），
  遂改为**推为主、补发兜底**：D3 重写为两层投递，D5 改为三态记账（推成功 / 补发成功 / 待补发），
  状态栏 `+N pending` 的含义收窄为「推送没成功、待补发」。D2 的标记与判据不变——它正是兜底层。
- 2026-12-13 实现期补两条（都影响「会不会重复发」）：
  (a) **`/refresh` 不触发入站补发**：该命令自己就会补发，若入站路径也先补一次，同一条命令会补两遍，
  第二遍空手而归还会多回一句「没有未送达的回复」。实现里按 `intent.kind === "native" && id === "refresh"`
  跳过入站那次；
  (b) **推送目标**取授权发送者（ADR-0010 的白名单），没有就用最后一条入站报文的 `userId`——
  桥不需要为了推送先发明一个新身份。
- 2026-12-13 呈现口径补一句（承接 ADR-0016 的既有实践）：`/refresh` 的**查询结果**（「没有未送达的回复。」）
  **不加**前缀，与 `/status` / `/help` 同类；**进度回执**（有活动轮次时的「当前轮次仍在跑…」）与**意外情况**
  （补发失败、超限截断）**加** `[bridge] `，与 `/new` 进度回执同类。补发正文本身永远不加。
- 2026-12-13 补发顺序按**会话条目的先后**，不按标记的记录时间：多个未认领 run 可能落在同一毫秒，
  那时按时间排、再拿 `entryId` 当兜底键会把 `a10` 排到 `a2` 前面（字典序），手机上就会看到乱序结果。
  条目位置天然是时间序，缺条目（历史被裁剪）的那些另记 `missingIds`，不参与排序。
- 2026-12-13 D4 的阈值口径：20 沿用 [ADR-0015](0015-reply-count-equals-logical-messages.md)，但两者判据独立
  ——0015 数入站积压条数（超过就转存不逐条回复），本条数待补发条数（超过就只补最近 20 条），
  互不联动。
- 2026-12-13 D1 的「最后一条正文」要限定在**本次 run 内**：只跑了工具调用、或直接报错退出的 run
  一条正文都没有，此时去会话里取「最后一条 assistant 正文」会拿到**上一次**已经回过的内容，
  再推一次就是平白多打扰一条（用户看到的是一条重复回复，而这条 run 本身没有任何东西可回）。
  实现用 `agent_end` 事件里的 `messages` 判「本次 run 是否产出过正文」（`hasAssistantText`，
  `src/bridge-state.ts`），没产出就直接跳过并记 `undelivered skipped — run produced no assistant text`。
  判据是「任意一条 assistant 正文」而非「最后一条」：run 末尾若是纯工具调用，前面对用户说的话
  仍然该送到（那才是这次 run 的结果）。回归见 `test/index.test.ts`「未认领 run 没产出正文时不推」。
- 2026-12-13 回归用例改为**变异验证**过的强断言：`agent_end` 门禁（D1 本次 run 内）落地后，
  有几条用例只发 `agent_settled`、或传了读不到条目的空 ctx，于是「不推」是因为「没正文」而不是
  被测的那条判据——去掉判据代码照样绿。现已全部按真实顺序收尾（`settleWithText`）并加前提断言
  （如「推成功不重发」先断言确实推过一次、写过 `via:"push"`）。已验证：分别去掉
  local-input 排除、推成功的已送账单、`/refresh` 不双补的跳过、20 条上限，四条对应用例都会失败。
- 2026-12-13 未认领 run 的判定**不再要求「此刻没有挂着的微信 turn」**：`settleRun` 原来把
  「没人认领」写成 `else`（只在 `activeTurn` 为空时立案），于是最容易命中的时机反而漏掉——
  用户刚发完消息、那个 turn 的 claim 还没核销（pi 启动前压缩、无模型等）时委派结果回流，
  代码会先把这个 turn 按「未确认」失败，然后**什么都不记**，结果照样丢。
  改为：只要这次结算的 run 不是被核销的微信 turn（`startedWechatTurn !== turn`），就先失败那个
  turn、再照记未送达。D2 的判据原文是「run 的来源不是 local-input」，本来就没要求「没有 turn 在飞」。
  回归见 `test/index.test.ts`「微信 turn 还没核销时有别的 run 结算」。
- 2026-12-13 D5 的状态栏在**连接完成那一刻**必须刷新：`deriveStatus` 里 `connecting` 压过 `connected`，
  而登录前那几处 `updateStatus` 已经是历史了——`connecting = false` 落在 `startWechat` 的 `finally`，
  之后没有任何事件会再画一次，于是连接成功也一直显示 `connecting`，`+N pending` 跟着看不见。
  现在 `finally` 里清掉 `connecting` 之后补一次 `updateStatus`（并在连接成功时重算一次待补发条数）。
  回归见 `test/index.test.ts`「连接成功那一刻状态栏就是 `connected`」，变异验证：去掉那次刷新即失败。
- 2026-12-13 D5 的观测面补一处手机侧入口：`/status` 增加 `Undelivered: none | N pending — send /refresh
  to catch up`。状态栏在 pi 侧，人看手机时看不到；而 `/status` 本来就是「手机上问桥现在什么状态」的
  那一行。口径与状态栏完全一致（推送没成功、待补发）。**多数时候它会显示 `none`**：入站报文处理前
  会先补发，只有补发也失败时才留得住 `N pending`——所以它不是「未送达总数」，别拿它对账。
  `/status` 默认关（ADR-0007），要用得先在面板打开。
- 2026-12-13 D2 补一条否定判据：**被取消的 run 不推**。`agent_settled` 事件自带 `aborted`
  （pi 的类型定义：`AgentSettledEvent.aborted`，注释就是「例如用 Escape 结束」）。取消是人的明确
  意思，而那种 run 多半只留下半截话——推上去既不完整，还会占一条待补发名额、之后再被补发一次。
  现在遇到 `aborted === true` 的未认领 run 直接跳过，日志 `undelivered skipped — run was aborted`。
  注意这只管**未认领**的 run：认领中的微信 turn 被 `/stop` 或 esc 中断，仍走既有的
  `replyActionFor` → `aborted` 分支（那条路本来就要回一句「已停止」）。回归见
  `test/index.test.ts`「被取消的 run 不推」，变异验证：去掉守卫即失败。
- 2026-12-13 D3 补一条**顺序不变式**：入站补发必须排在 ADR-0010 的白名单鉴权**之后**。补发用的是
  `bot.reply(msg, …)`——收件人就是触发它的那条入站报文。若把补发提到鉴权之前，任何一个陌生人的
  一条消息都能把待补的正文（委派结果、私有上下文）带走，而日志里只会留一条「未授权丢弃」。
  回归见 `test/index.test.ts`「未授权发送者的入站不触发补发」，变异验证：把补发挪到鉴权之前，
  断言的 `replyTexts()` 立刻从 `[]` 变成 `['委派结果：机密']`。
- 2026-12-13 D2 补一条**读取范围不变式**：未送达状态只读**当前分支**（`sessionManager.getBranch()`），
  不读整份会话文件（`getEntries()` 的语义是「文件里所有条目」，包含被 fork / rewind 放弃的分支）。
  用整份文件有两个真实后果：①放弃分支里的 `wechat-undelivered` 永远算待补发，状态栏挂一个清不掉的
  `+N pending`；②那个分支里的 assistant 正文可能被当成「最后一条」推到手机，把用户已经回退掉的内容
  发出去。分支是「当前历史」的唯一权威，`getBranch()` 从 leaf 回溯正是它（pi 的类型里就在
  `ReadonlySessionManager` 上）。回归见 `test/index.test.ts`「只读当前分支：被 rewind/fork 放弃的分支里
  的标记不算待补发，也不推它的正文」，变异验证：退回 `getEntries()` → 状态栏立刻变成 `+1 pending`。
- 2026-12-13 D5 补一条**写盘失败的处理**：pi 的 `appendCustomEntry` 在持久化失败时会回滚内存并
  **把异常抛出来**（磁盘满、会话目录只读）。三处调用点原本是裸调用，后果分别是：标记写失败 →
  整个结算路径中断（排队中的微信消息不会被推进、状态栏也不刷新）；推成功后「已送达」写失败 →
  被记成 `undelivered push failed`（谎报窗口问题，还会让日志分析得出错误结论）；补发后记账失败 →
  异常冒到入站处理，用户那句话直接没被处理。
  现在三处各自 try/catch（`undelivered mark not persisted — 这条没有兜底凭据` /
  `undelivered push bookkeeping failed — 下次补发会重发这一条` / `undelivered flush bookkeeping failed
  — 已送的会在下次重发`），并且 `undelivered pushed` 与记账**解耦**：送没送到只看推送那一步。
  已知代价写在日志措辞里：记账失败时下一条补发会重发一次（宁可多打扰，不可假报失败）。
  回归见 `test/index.test.ts`「写标记失败也不能挡住结算」「推送成功但记账失败」，两处变异均失败。
- 2026-12-13 **阴性对照发现「accepted」不是 token 有效性的证明**（影响本条的实验结论强度，必须记下来）：
  用**故意损坏**（末位字符翻转，长度仍 136）与**空串**的 `context_token` 各调一次 `sendmessage`，
  **两次都被接受**并返回 `message_id`：

  ```text
  control-bad-token   → accepted  {'message_id': 7537596036056793000}
  control-empty-token → accepted  {'message_id': 7537596057351238000}
  ```

  也就是说：`sendmessage` **不校验 `context_token` 本身**（至少不校验其完整性与非空），SDK 那一侧的
  `NoContextError` 是**本地缓存缺失**，不是平台拒绝。这条对照把「窗口实验」的判别力问题摊开了：
  「推送被接受」既可能意味着「token 还有效」，也可能只是平台压根不看它——**光凭 accepted 无法区分**，
  所以 t+15m…t+2h 那几行 `ok` 只能证明「API 收下了」，不能证明「token 还新鲜」。

  仍然成立的两条：①推**不会**换新 token（响应只回 `message_id`）；②SDK 在本地缓存为空时抛
  `NoContextError`（`test/client-lifecycle.test.ts` 有正反两条）。
  需要外部信息才能定论的部分：**两条对照消息是否真的到达了手机**。到了 → token 对投递无关（窗口问题不
  存在，D3 的「失败是常态」这一前提要弱化，推其实是「有缓存 token 就几乎必成」）；没到 → accepted ≠
  delivered，那么 t+15m…t+2h 的读数同样需要「真机确认」才算数（而那几次用户已确认收到）。
  在拿到这个答案之前，票 09 的「窗口下限」结论**不写**——写成任何具体小时数都是把弱证据当强证据。
- 2026-12-13 **补上台架证据：假平台 e2e（`npm run drill:bridge`）**。真 pi + 真桥扩展 + 真 SDK +
  真 HTTP，只把微信平台换成本地假服务器，四个阶段覆盖本条的每条链路：①入站→模型→回复；
  ②入站前补发（平台先收到旧正文、再收到新回复，`flushed {trigger:"inbound",count:1,missing:0}`）；
  ③非入站派生的 run 结算后**主动推送**（`recorded` + `pushed`，无 `push failed`）；
  ④`/refresh` 触发补发（`trigger:"refresh"`），再发一次回「没有未送达的回复。」；
  ⑤让下一次发送返回 HTTP 500：补发失败但标记保留，`/status` 仍报 `Undelivered: 1 pending`，下一个入站补上后回到 `none`
  （这条正是 UAT 手册「反向验证」那段的自动化版本，也是 D3「失败一律落补发层」的直接证据）
  这条证据补的是此前只有 mock 的那一层：bot 是 mock 的，证明不了「真的会那么回话」。
  写它时被真机打回两个假设，已记进脚本：插标记必须接 `parentId`（否则 `getBranch()` 只看到孤立叶子，
  补发变 `missing:1`）；给已 delivered 的 entryId 补标记是空操作（已送账单共用）。

- 2026-12-13 **修一处自相矛盾的回话**（`/refresh` 补发失败时的双重答复）：原实现里
  `/refresh` 只看 `sent === 0` 就回「没有未送达的回复。」，而补发失败时 `flushUndelivered`
  已经发过「未送达回复补发失败，仍保留待下次补发」——两条一起到，用户会以为东西丢了。
  现在 `flushUndelivered` 返回 `{ sent, failed }`，只有「本来就没有待补发的」才回 `none`。
  证据：单测「/refresh 补发失败时不再补一句「没有未送达」」+ 假平台 e2e 阶段 E（变异回旧写法 → 两条都红）。

- 2026-12-13 **修一处重复投递竞态**：推送是异步的——标记一落盘、`bot.send` 还在飞的时候，用户发来一句
  微信消息就会触发入站补发，而补发读到的是同一份「未送达」标记，于是**同一段正文被送两次**。
  现在桥侧维护一个「正在推送」的 entryId 集合，补发跳过这些条目（推送自己会记账）。
  触发条件很窄但真实：必须**已经**有一条待补发，才有入站补发这一步。证据：单测
  「推送进行中的条目不会被同一时刻的入站补发重复发送」；假平台 e2e 阶段 H（先把一条推送打失败、
  再让下一条推送挂在网络上、标记落盘后插一条入站）。两处都做了变异验证（去掉跳过逻辑 → 单测红、
  e2e 实测同一条出现 2 次）。

- **2026-12-13（票 09 收尾）**：实测点收到 t+4h（`deltaFromInboundSec=14400`，`ok` + `message_id`）后，
  用户确认「这么长已足够支撑目标」，不再为 t+8h / t+24h 阻塞；调度器仍会自动跑，读数用
  `node ~/.pi/agent/wechat-push-probe/backfill.mjs` 出表后再补。**结论边界不变**：这些 `ok` 只证明
  「API 接受了」，对照实验（坏 token / 空 token 同样 `accepted`）说明 token 有效性测不出来，
  所以「窗口宽度」不能写成「用户一定收到」的保证。
- 2026-12-13 审查后补三处（均为「不要静默」的同一方向）：
  (a) `entriesOf()` **不再退回 `getEntries()`**——那是 D2 补充明令禁止的路（整份文件含放弃分支），
  拿不到 `getBranch()` 就记 `undelivered entries unavailable — …` 并返回空表；这一次少显示 pending
  是可接受的降级，把放弃分支的正文推给用户不是。
  (b) 桥断开 / 重登期间产出的正文仍**不记也不推**（能力边界未变），但补一条日志
  `undelivered skipped — bridge not connected`：真机排障要能把「压根没记」与「记了没推」分开。
  (c) 待补发正文已被裁剪时，`/refresh` **不再**回「没有未送达的回复」（`flushUndelivered` 返回
  `missing`，与 `failed` 同属已发过通知的终态），改发 `[bridge]` 说明「无法补发」。
  同轮把 `/status` 的判据行与 D5 修订记录对齐为实际输出
  `Undelivered: N pending — /refresh, or any WeChat message, catches up`（多给了零摩擦的那条路）。
- 2026-12-13 二轮审查后补三处（两条 P2 / 一条 P3）：
  (a) **`undelivered skipped — run produced no assistant text` 改成 `info`**。桥的 logger 阈值是
  `info`（`createLogger({ transport: fileTransport })`），而本条与 README「日志关键行」、D1 修订记录、
  下方「可观测」都把这一行当成 UAT 判据——写成 `debug` 等于「永远查不到」。按 README 做 UAT 的人
  只会得到「验不出来」，而「验不出来」与「判据没生效」在观感上无法区分。回归
  `test/index.test.ts`「未认领 run 没产出正文时不推」现在同时断言日志级别（改回 `debug` 即红）。
  (b) **`stop` / `esc` 不排在入站补发后面**（D3 的顺序不变式补一个例外）。原来的豁免只给了
  `/refresh`，于是中止动作要等一整轮补发送完才执行——积压 20 条、单条超时 15s 时最坏到分钟级，
  而用户敲 stop 的典型场景恰恰是「桥看着像卡住了」。这与 ADR-0021「stop 始终可用」冲突
  （仓库为此已有「去向阶段仍可 stop」「`/stop` 不等待积压窗口或媒体下载」两条用例）。补发并没有丢：
  下一条普通入站照常把它送出去。回归 `test/index.test.ts`「stop 不被补发挡住」。
  (c) **关掉的 `/refresh` 不再豁免入站补发**（P3）：豁免的判据是「这条报文自己会补发」，
  而 `/refresh` 可在面板关闭（D6：不豁免、默认开），关掉后那条报文只会回「命令 /refresh 未在微信端
  启用」——再跳过补发，待补的正文一条都送不出去（并且 `undeliveredOverflow` 的文案还在引导用户
  发 `/refresh`）。现在豁免条件带上 `enabledFor("refresh", false)`。回归
  `test/index.test.ts`「/refresh 被关掉时不豁免入站补发」。
  三处都做过变异验证：分别改回 `debug` / 去掉 stop / 去掉启用判定，对应用例立即变红。
- 2026-12-13 审查后补一处**文案与开关不一致**（P3）：`undeliveredOverflow` 固定写「再发 /refresh，
  或在微信里发一句话」，而 `/refresh` 可在面板关掉（D6）——关掉后照文案去敲只会得到「未在微信端启用」。
  上一条修订只改了豁免判据，文案这半没跟上。现在 `undeliveredOverflow(dropped, refreshAvailable)`
  按开关给路径：关掉时只说「在微信里发一句话就会继续补发」。回归 `test/origin.test.ts`
  「未送达超限话术按 /refresh 是否可用给路径」与 `test/index.test.ts`「关掉 /refresh 时，超限说明
  不再引导用户敲那条命令」（后者走真实 wiring，不是拼字符串）。

- 2026-12-13 审查后补两处（P3，都是「别让判据与实现自相矛盾」）：
  (a) **`local-input` 的排除提到连接判定之前**。原来先判「桥没连上」，于是只要桥没连着，
  TUI 里**每一次**本地 run 都会写一条 `undelivered skipped — bridge not connected`；而 README 与
  本条把那一行定位成「断线期间有正文没记也没推」的排障判据——本地输入本来就不进未送达，
  按它排查会误判成丢了一段正文。回归 `test/index.test.ts`「桥没连上时本地输入的 run 不写
  「bridge not connected」」，变异验证：把两段判定换回原顺序即红。
  (b) **`isMark()` 一并校验 `at`**。本模块的契约是「读不懂的条目一律跳过，不编造」，但原来只校验
  `entryId`：手改过 / 旧格式的标记会带着 `undefined` 的 `at` 进来，`pendingMarks` 的
  `a.at - b.at` 得到 `NaN`（排序退化成不稳定），而 `UndeliveredItem.at` 声明为 `number`。
  回归 `test/undelivered.test.ts`「标记带 entryId 但缺 / 非有限 at」。
