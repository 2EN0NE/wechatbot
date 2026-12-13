# TODO — 已知遗留项

本文件记录**已知但有意未修**的问题，以及「为什么当时不动它」。
每条都写明上下文、现状、可选修法与验收标准，避免下一个人重走一遍判断。

约定：

- 只记「已经想清楚、但被推迟」的项；纯待办清单不记在这里。
- 新增条目先读对应 ADR，别在没读的情况下推翻已定决策。
- 关闭条目时删掉整节（历史在 git 里），不要留 `~~删除线~~`。

当前条目：

1. [积压超限转存不下载媒体](#1-积压超限转存不下载媒体)（2026-10）
2. [时间标记与 `foldQueuedTurns` 折叠块的相对位置](#2-时间标记与-foldqueuedturns-折叠块的相对位置)（2026-10）
3. [`archived` 归档记录只增不减](#3-archived-归档记录只增不减)（2026-12）

---

## 1. 积压超限转存不下载媒体

**归属**：`pi-agent/`　**严重程度**：P2（会造成媒体内容不可恢复，但文案已如实说明）　**相关决策**：ADR-0015

### 上下文

ADR-0015 立了不变量「回复数 = 逻辑消息数」，并明确了**超限归档例外**：离线积压超过 20 条时，
整批文字先归档，再向 pi 终端提交不触发 run 的摘要（`wechat-backlog`），
微信侧只推一条 `[bridge]` 通知，**不逐条回复**——否则重连后 21 条积压会变成 21 条回复刷屏。

转存路径（`pi-agent/src/index.ts` 的 `transferBacklogToTui()`）做两件事：

1. 把整批写进归档文件 `~/.pi/agent/wechat-backlog-<时间戳>-<UUID>.json`；
2. 在 TUI 里显示一条带编号的摘要（每条一行，`textPreviewFor` 脱敏到 80 字符）。

归档 JSON 的字段是 `{ userId, type, timestamp, text }`，且只有 `text`。而媒体消息的
`IncomingMessage.text` 并不承载内容：SDK 的 `extractText()`
（`nodejs/src/message/parser.ts:112-136`）对图片给的是 `image_item.url`（缺失才回退 `[image]`），
语音给转写文本或 `[voice]`，文件给 `file_name`，视频恒为 `[video]`。真正的字节只能靠
`bot.download(msg)`，而它需要的 `media` / `aeskey` 这些字段**都不在归档里**。
所以：**21 条积压里若含图片，归档只有一条 URL（无 aeskey、无字节），原图永久不可恢复**
（平台侧也不会重投——SDK 收到报文时游标已经推进）。

### 现在是什么状态（已做的那一半）

只是把文案说准了，行为没变：

- 归档提示：`完整文字内容（图片 / 语音 / 文件不含在内）：<路径>`
- 微信通知：`…超过 20 条上限，已转存到 pi 端归档，请在那里查看（仅文字内容，图片 / 语音 / 文件未保留）。`
- `README.md` 的离线积压 UAT 预期同步为「有全部**文字**内容」。

所以这不再是「静默丢失」，但媒体确实没保住。

### 为什么当时没动

1. ADR-0015 承诺的是「不丢消息」，没承诺「保留媒体」；补下载等于**扩大**了这条 ADR 的范围，
   应该先改 ADR 再改代码。
2. 它不是一个 `try/catch` 的距离：要定下载失败的降级、体积上限、落盘目录、临时文件清理、
   超时与并发（积压场景下网络刚恢复，最不适合串行下载 20 个媒体）。

### 可选修法

- **A（完整）**：转存前对 `overflow` 里的媒体逐条 `bot.download`，落到
  `~/.pi/agent/wechat-backlog-<ts>/`，归档 JSON 每条加 `mediaPath`；单条失败写 `mediaError`
  且不阻断整批与微信通知。
- **B（性价比最好）**：只下载图片，语音 / 文件 / 视频继续占位——微信侧图片最常见，
  且图片一旦丢失无法让用户「重发同一份」。
- **C（维持）**：现状。若长期不做，建议在 ADR-0015 里补一句「转存只保文字」，把边界写成决策。

### 验收标准

- 构造 21 条积压、其中 3 条图片：归档 JSON 里 3 条记录带 `mediaPath` 且文件真实存在、
  可被 `read` 打开；其余条目行为不变。
- 让其中 1 条下载失败：该条带 `mediaError`，另外 20 条不受影响，微信侧仍**只有一条** `[bridge]` 通知。
- 不回归：`pi-agent/test/index.test.ts` 里「> 20 条整批转存 TUI + 一条 `[bridge]` 通知，零回复」保持绿。

---

## 2. 时间标记与 `foldQueuedTurns` 折叠块的相对位置

**归属**：`pi-agent/`　**严重程度**：P3（语义误导，仅在 stop-折叠路径出现）　**相关决策**：ADR-0015（时间行）/ ADR-0016（呈现层）

### 上下文

远端入站消息进 prompt 时形如 `[wechat] [2026-08-24 21:10:03 +08:00] 你好`：
`[wechat] ` 是呈现前缀，紧跟的方括号是**这条报文自身的平台时间**
（`msg.timestamp`，即 `wire.create_time_ms`，不是墙钟）。`SYSTEM_PROMPT_SUFFIX` 里对模型声明的
正是「紧跟前缀的括号时间是用户从手机发出本条消息的时间」。

构造顺序在 `pi-agent/src/index.ts` 的 `buildWechatTurn()`：

```ts
const folded = foldQueuedTurns(mergeSplitContents(contents), historyTurns.map((t) => t.content));
const prefixed = withWechatPrefix(folded);
content: withTimeLine(prefixed, timeLine)
```

`foldQueuedTurns()`（`pi-agent/src/bridge-state.ts`）处理「用户发 `stop` 时还有排队 turn」的场景：
它把那些未处理的 turn 折成一段**文本块贴在开头**，形如

```
\n\nEarlier WeChat messages arrived after an aborted turn. Treat them as prior user messages, in order:
\n\n1. <旧消息>
\n\nCurrent WeChat message: <本条>
```

这段折叠块整体挂在 `[wechat] ` 之后，于是 `withTimeLine()` 插入的标记落在
**「Earlier WeChat messages」列表之前**：

```
[wechat] [2026-08-24 21:10:03 +08:00] \n\nEarlier WeChat messages … \n\nCurrent WeChat message: 你好
```

这个时间戳其实是**当前这条**消息的时间，但视觉上紧跟在一批旧消息前面。模型有可能把它读成
「先前那批折叠消息的时间」，与 system prompt 的声明自相矛盾。

### 现在是什么状态

行为未变。`withTimeLine()` 本次只加固了另一件事：`withWechatPrefix()` 在「首块非 text」分支
只产出裸前缀 `[wechat]`（无尾空格），旧实现会把标记插到前缀**之前**（`[ts] [wechat]`）；
现在由 `insertAfterPrefix()` 兼容，产出 `[wechat] [ts]`。

### 为什么当时没动

修它要让 `withTimeLine()` 理解 `foldQueuedTurns()` 的内部结构（知道哪一段是「当前消息」），
或者把折叠结果从「一个字符串」改成「结构化 blocks」——后者是 `bridge-state.ts` 的契约变更，
影响折叠块的文本形态与既有单测。收益只在「发 stop 且紧接着发新消息」这一条窄路径上，
所以先记下来，不顺手改。

### 可选修法

- **A（结构化）**：`foldQueuedTurns()` 返回 blocks（折叠块一个 text block、当前消息一个 text block），
  `withTimeLine()` 只对最后那段 text 加标记。语义最准，改动最大。
- **B（简单）**：折叠发生时 `buildWechatTurn()` 传 `timeLine = null`（即 `historyTurns.length > 0` 时不注入时间），
  宁可不给时间，也不给错位的时间。改动 2 行，代价是这条路径没有时间信息。
- **C（文档化）**：维持现状，在 `SYSTEM_PROMPT_SUFFIX` 补一句「若整段以折叠提示开头，时间戳指当前这条」。
  成本最低，但把复杂度转移给了模型。

### 验收标准

- 构造 `/stop` 标记已排队轮次待折叠的场景（先发消息 A 使其排队 → 发 `stop` → 再发消息 B），
  断言送进 `pi.sendUserMessage` 的 content 里时间标记的位置：
  - 方案 A：标记只在 `Current WeChat message:` 之后；
  - 方案 B：content 里根本没有 `[YYYY-MM-DD …]`。
- `pi-agent/test/bridge-state.test.ts` 补一条对应单测（当前只有 `withTimeLine` 的单元级覆盖，
  没有「折叠 + 时间行」的组合用例）。

---

## 3. `archived` 归档记录只增不减

**归属**：`pi-agent/`　**严重程度**：P3（不占名额、不影响功能，只是文件会慢慢肥）　**相关决策**：ADR-0018、ADR-0025

### 上下文

`WorkspaceRoster.archived` 是「不能再从微信选回」的路径集合，只有 `/archive` 会往里追加，
**没有任何删除路径**。本机现状：`~/.pi/agent/wechat-roster.json` 里
`wechat-workspace` 工作目录已有 3 条、`wechatbot` 工作目录 4 条归档记录，只增不减。

ADR-0025 引入「过期淘汰」时，过期淘汰只碰 `sessions`，明确不动 `archived`（D4 第 3 条）。

### 现在是什么状态

不影响名额、不影响功能、不影响检索候选（归档项本来就不进检索候选）。唯一后果是
`wechat-roster.json` 里这门数组会随使用时间线性增长，量级极小（一条路径 ≈ 100 字节）。

### 为什么当时没动

清归档记录**等于改归档语义**：归档的定义是「不能再从微信选回」，一旦记录被清掉，
那个会话就有资格被 `/history` 检索到并重新纳入名单——这不是清垃圾，是让归档过期。
要做就得先裁「归档是否应该有期限」，那是决策而不是清理。

### 可选修法

- **A（给归档加期限）**：与 ADR-0025 同一套 TTL，超期的归档记录一并移除。语义变化最大，
  但也是唯一能真正止住增长的路。
- **B（只压缩重复项）**：`archived` 已经是 `new Set` 去重，没有可压缩空间——此路不通。
- **C（不动）**：接受线性增长。100 字节/条的量级下，一年用满也就几十 KB。

### 验收标准

- 若采纳 A：`test/roster.test.ts` 覆盖「超期归档记录被移除 → 该会话重新出现在 `/history` 候选里」，
  且 `wechat-roster.json` 的归档数组在多次过期淘汰后不增长；日志里能查到移除了几条。
- 若采纳 C：本条关闭（删除整节），不为「文件会变大」留长期条目。
