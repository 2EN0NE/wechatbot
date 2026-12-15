# @wechatbot/pi-agent

Pi 扩展——在 pi 里输入 `/wechat`，终端扫二维码，即可用微信跟 Pi 聊天。

## 安装

**本仓不向 npm 发布。** registry 上的 `@wechatbot/pi-agent` 是上游 `corespeed-io/wechatbot` 的旧实现
（0.1.3 的 `src/index.ts` 只有 346 行，**没有** `/new`、`/resume`、`/archive`，也没有远端豁免）。
`pi install npm:@wechatbot/pi-agent` 或 `pi -e npm:@wechatbot/pi-agent` 装到的是那份代码，不是本仓——
症状是微信里发 `/new`、`/resume` **毫无反应**（被当成普通文本交给模型）。

### 从 git 安装（推荐：换机器 / 不想管构建）

```bash
pi install git:github.com/2EN0NE/wechatbot
```

安装自己的 fork 时，把 `2EN0NE/wechatbot` 换成 fork 的所有者和仓库名。

仓库根的 `package.json` 就是 git 安装入口（`pi.extensions` 指向 `pi-agent/src/index.ts`），
`nodejs/dist` 构建产物**已入库**，所以安装侧不需要 tsc——pi 对 git 源只跑
`npm install --omit=dev --legacy-peer-deps`（而 npm 11 默认也不跑安装脚本）。
这也是改 SDK 后必须同提交重建 `nodejs/dist` 的原因（CI 会查）。

### 从本仓目录安装（开发用）

```bash
git clone <本仓地址> wechatbot && cd wechatbot
(cd nodejs && npm ci)      # 安装依赖；prepare 钩子顺带构建 dist/
(cd pi-agent && npm ci)    # file:../nodejs 链接到上一步构建出的 dist/

pi install ./pi-agent      # 本地目录：pi 只加载，不复制、不装依赖
```

试用而不写入设置：

```bash
cd pi-agent && pi -e ./src/index.ts
```

**不要只拷贝 `pi-agent/` 一个目录去用**（git 安装不属此列：它会把整个仓库 clone 下来）。
它对 SDK 的依赖写的是 `file:../nodejs`，单独拷走会找不到同仓的 `nodejs/dist`，报错是
`ERR_MODULE_NOT_FOUND .../nodejs/dist/index.js` 或 `TS2307`，看不出根因。

远端豁免有独立的前置条件，见下文[免确认模式](#免确认模式new-不被-tui-确认框拦住)。
`ui_prompt_*` 等待回执需要 pi 1.6 或更新版本；旧版遇到第三方提示框时，微信侧不一定能收到提醒。

## 用法

在 pi 里：

```
/wechat          扫二维码 → 把微信接到当前 pi 会话
/wechat-setting  配置微信端命令穿透与不活跃超时（项目级/用户级面板）
```

已连接时再次 `/wechat` 会弹出菜单：Reconnect（重连）/ Disconnect（断开）/ Status（状态）/ Cancel。

### 连接后（在微信里给 bot 发消息即可）

```
> /wechat

  📱 用微信扫这个二维码：

    ▄▄▄▄▄▄▄ ▄▄▄ ▄▄▄▄▄▄▄
    █ ▄▄▄ █ █▀█ █ ▄▄▄ █
    █ ███ █ ▄▀▄ █ ███ █
    █▄▄▄▄▄█ █ ▄ █▄▄▄▄▄█
    ▄▄▄▄▄ ▄▄▄█▄▄▄ ▄▄▄▄▄
    █▄█▀█▄▄ ▀▀▄▀▀█▄▀█▀▄

  [wechat] ✓ 已连接：e06c1ceea05e@im.bot

# 在微信里发「帮我看看这个 bug」…
# pi 处理后把回复发回微信。
# pi 思考期间微信显示「对方正在输入中…」。
```

### 微信侧命令（从手机发给 bot）

| 命令 | 作用 | 默认 |
|---|---|---|
| `stop` / `/stop` / `esc` / `/esc` | 中止当前正在处理的轮次（排队的消息折叠进下一条入站消息作为历史上下文） | 恒可用（豁免） |
| `/compact` | 触发上下文压缩（pi 忙时拒绝，提示先 stop） | 恒可用（豁免） |
| `/reload` | 重载扩展 / 技能 / 命令 / 主题 / 上下文文件（等同 pi 的 `/reload`；pi 忙或会话交接未完成时拒绝）。微信会短暂离线，随后用本地凭证免扫码自动连回 | 恒可用（豁免） |
| `/new` | 开启新会话（桥会自动重连，免扫码）；旧会话保留在微信可恢复名单里 | 恒可用（豁免） |
| `/resume` | 列出可恢复名单（最近访问 + 记录条数），回数字切入其它会话 | 恒可用（豁免） |
| `/history [一句话]` | 在当前目录的历史会话里按内容检索，给最多 5 条候选（带命中片段），回数字切入；不带参数列最近 5 个 | 恒可用（豁免） |
| `/archive` | 归档当前会话：先 `0/1` 确认，再从剩余会话或「新建」里选去向 | 恒可用（豁免） |
| `/refresh` | 把**推送失败**的未送达回复补发给你（推送成功的不会重发；没有就说没有） | 开 |
| `/status` | 查询模型、token、成本、上下文占用、名单占用 | 关 |
| `/help` | 说明 + **基础命令**（桥恒有）+ **当前项目可用的技能 / 插件命令**（随项目与扩展变化）两段清单 | 开 |
| 插件命令（`/skill:*`、prompt 模板、非交互扩展命令） | 穿透到 pi 执行，skill/prompt 的回复自然回微信 | 关 |

`stop`/`esc`、`compact`、`reload`、`new`、`resume`、`archive`、`history` 共七条恒可用、不可关闭
（名单满额时只能靠归档腾位，关掉会让 `/new` 彻底不可用）；`/help` 与 `/refresh` 默认开
（前者是发现入口，后者是取回没送到手机的回复的入口），其余命令默认关闭。在 pi 终端执行 `/wechat-setting` 打开面板，按「项目级 / 用户级」作用域 + 「原生 / 透传 / 设置」分区逐个配置；按 `/` 可逐字符筛选当前分区快速定位。

每次（重）连接后，某微信用户发来**第一条消息**时会先收到一份 `/help` 欢迎语（同一连接期内每用户一次）；连接时 pi 终端也会显示一份。由会话替换交接（`/resume`、`/archive` 去向、`/new`）引起的重连不补发——分隔提示与切换回执已经交代了上下文。

### 不活跃超时

pi 处理一个轮次时若超过阈值（默认 60 秒，可在 `/wechat-setting` 配置）无任何进展（无消息/工具更新），桥会向微信发送一次提示，附上最新流式回复文本，说明「长任务仍在跑属正常、不回复即继续等待」，并提示可发送 `stop` 中止；不自动中止。每轮至多提示一次。

### 名单过期淘汰（ADR-0025）

微信可恢复名单只有 5 个名额。长期没活跃的会话会被**过期淘汰**移出名单，让名额自己释放出来：

- 窗口默认 **7 天**，在 `/wechat-setting` → 设置区可以循环改成 3 / 7 / 14 / 30 天或**关闭**；
  项目级可以「继承用户级」或单独覆盖（与不活跃超时同一套交互）。
- 判据是 `max(最近访问, 会话文件 mtime)`——**本地 TUI 里打开过也算活跃**。只按微信侧访问时间判，
  会把「我在电脑上天天用、但一周没从手机碰过」的会话误杀。活跃时间未知的老条目一律保留。
- 执行时机三处（共四个触发点）：桥启动时一次；打开 `/resume` 或 `/history` 菜单之前各一次（名额吃紧的痛点就在这两个入口）；
  `/new` 判断「名单是否满额」之前再扫一次（满额时先清掉窗外的那几条，而不是直接逼你 `/archive`）。
- **当前会话永不被淘汰**；淘汰只移出名单，**不删 pi 会话文件与历史，也不进归档**——被淘汰的会话仍可
  用 `/history` 检索回来。
- 告知方式：日志 `roster expired`；并在**下一次 `/resume` 菜单底部**加一行
  `已清理 N 条长期未用会话（可用 /history 找回）。`（本进程内只出现一次，不单独推送微信）。
- 窗口设为 `0` 就是关闭：一条都不淘汰。

### 未送达回复与补发（ADR-0026）

桥只给「由微信入站派生」的轮次发正文。**不是由微信入站派生**的 run（委派结果回流、其他扩展唤醒）
产出的最后一条正文原本会被丢掉——表现就是「委派的时候回了一句，委派完之后结果那句收不到」。
现在这条路分两层走：

1. **主动推送**（默认路径）：那个 run 结算时，桥立即把它的**最后一条**正文用缓存的 `context_token`
   直接推到你手机，你什么都不用敲。同一时刻还会在会话里记一条 `wechat-undelivered` 标记。
2. **补发**（推送失败时）：token 过期、网络失败、平台拒绝……推不动就留着标记，等下一次自然时机送出：
   你发任意一条消息时**先补发再回你**；或者你直接发 `/refresh`。

细节：

- 口径是「**回复人的最后一句**」：一个 run 只算它最后一条 assistant 正文，中间的「我先看一下」不发。
- TUI 本地输入派生的 run **不进未送达**——你就坐在终端前面，推手机纯噪音。
- 补发正文**不加** `[bridge]` 前缀：作者是模型，不是桥通知。只有「补发失败」「超过单次上限」这类
  桥要说的话才带前缀。
- 一次最多补发 20 条（与离线积压同一阈值），超出只补最近的并附一行说明。
- 补发是逐条发送的，而且就发生在你那条消息被处理**之前**（顺序本身是设计要求）：积压 20 条时，
  你这条消息与后续报文的处理会被推迟到头几条发完为止。这是有意的取舍（宁可慢一拍，也要让结果先到），
  不是卡住了。**两个例外**：`stop` / `esc` 不等补发（中止本身要快，见 ADR-0021），
  `/refresh` 也不会被先补一次（它自己就补，否则同一条命令补两遍）；关掉的 `/refresh` 不算例外，
  因为那条报文只会回「未启用」。
- 如果某条待补发的正文已经被 pi 裁剪掉（历史里找不到了），桥会明确告诉你「无法补发」，
  而不是回一句「没有未送达的回复」——那种情况确实是永久丢了，不能假装没有。
- 记录是 append-only 的 pi 自定义条目（`wechat-undelivered` / `wechat-refreshed`），**不复制正文**：
  重发时按条目 id 从会话里取原文，不会漂移。标记跟着会话文件走，切换会话后仍然有效。
- 状态栏出现 `+N pending` 表示「推送没成功、还在等补发」——看到它就可以发 `/refresh`。
- **平台窗口实测**（ADR-0026）：最后一次入站之后 **4 小时**仍能推、**8 小时**被拒（`-2 prepare failed`）。
  所以隔夜之后的第一次推基本会失败，落到补发——这不是异常，是这条链路的常态。

### 会话导航（`/resume`、`/history`、`/archive`）

微信只维护一份**可恢复名单**，最多 5 个会话，引用 pi 原生的会话文件：正文、历史与压缩仍由 pi 管，
桥不复制一份对话。首次 `/wechat` 连接时把当前会话纳入名单；之后 `/new` 建出的新会话各占一个名额，
本地 TUI 切到别的会话不会被自动加进来。

- `/resume` → 按最近一次正式对话或成功切入排出 1–5（带时间和「N 条记录」，当前项标「当前」）。
  只回**整条纯数字**且命中本次列表的编号才算选择；其它回复结束选择、照常按普通对话处理。
- `/history 上周聊的信用卡额度` → 在当前目录的历史会话里做本地检索（中文二元组 + 英文词、IDF 加权），最多 5 条，每行下面附 ≤30 字的命中片段；回数字切入，其它回复结束选择。不带参数 = 最近活跃 5 个。候选限定「会话头 cwd = 当前 cwd」：同目录可能混着别的工作目录建的会话（如 worktree），而 pi 会在会话自己的工作目录里恢复它，切过去等于换掉桥的工作目录，所以排除；头里 cwd 为空的老会话按同目录处理。已归档会话不进候选（不绕过 `/archive`）。取不到会话列表时明确回「取不到会话列表，这次检索没做成」，**不会**说成「没搜到」。
- 检索命中的会话可能不在可恢复名单里：切入时它在**交接记账**那一步被纳入名单，名单满则挤位（顶掉「最久未访问且不是当前会话」的一条），并在 `=== 会话已切换 ===` 里点名被挤掉的会话（pi 原始会话与历史仍在）。写盘失败按「交接未完成」回执，不回滚 pi 侧切换。
- `/archive` → `0` 取消 / `1` 确认，确认后当前会话退出名单（pi 原始会话和历史仍在），
  接着**必须**选去向：剩余会话占 1–4，`5` 固定新建。这一步的选项外输入会重发选项，不产生对话。
- 名单满 5 个时 `/new` 被拒：当前在名单内 → 先 `/archive`；当前在名单外 → 先 `/resume` 切入名单内会话再归档。
- 切入成功后微信先收到 `=== 会话已切换 ===` / `已切换到：<会话名>`，空一行后是目标会话**最近一问一答**
  （`Q: …`、空行、`FINAL A: …`，各自单行截断：问题 120 字、回答 400 字），正文从回执下面开始；
  回执里的 `Q` 只保留你当时自己打的那段——桥注入的 `[wechat]` 前缀、时间行，以及 org 这类扩展
  追加在消息尾部的 `[tag]` 块（如 `[org]` 简报）都会被剔掉；目标会话读不到历史时只发前两行，不编造回执。
  新建或切换期间收到的正文会暂存，交接回执送达后才发给目标会话；取消时请重发，桥不会把暂存正文发给旧会话。
  切换保留两秒备用提醒：若终端确认提示没送达且终端仍在等待，备用提醒也会请你到终端操作。
  恢复目标的工作目录已失效时，微信会收到失败回执，不会卡在 Pi 的目录选择器。
- 桥自写的选项与回执**不做 markdown 清洗**（清洗会把 `1. 选项` 的序号当成 markdown 有序列表删掉，
  菜单就丢了可回复的编号）；只有模型正文在发送前过 `stripMarkdown`。
- 微信里的命令、数字选项、选项提示与分隔提示都**不进 pi 对话历史**；选中当前会话只回执，不切换。
- 名单是否「已初始化」是独立持久事实，不等于「自动连接已启用」：主动 `Disconnect` 撤销自动连接，
  但已初始化的名单（包括空名单）在重连时**不会**重新把当前会话塞回去。
- 已展示的编号在执行前会再校验一次目标：归档确认时若当前会话已不在名单（例如这期间在 TUI 切走了），
  只回「没有名额可释放」、不进入去向选择；`/resume` 命中的会话已不在名单时，提示并重发最新列表。
- **已知限制**：从受理切换到 `=== 会话已切换 ===` 送达之间进程退出时，微信收不到切换提示，
  等待期间发的消息也不会补发——重启后用 `/resume` 确认当前会话，再重发那条消息。

以下目录会在 `/reload` 或重启后**自动连接**（无需再输 `/wechat`）：曾经成功连接过、且本地还有可用凭证。
没有凭证或凭证需要重新扫码时**不自动弹码**（停在扫码前，日志留痕），仍由你手动 `/wechat`；
在 `/wechat` 菜单里选 `Disconnect` 会撤销该目录的自动连接（不动凭证与名单）；自动连接同样先过单例锁，抢不到锁不会抢占。

名单与自动连接状态写在 `~/.pi/agent/wechat-roster.json`（按工作目录分区，原子替换）。
归档确认、切换后入列这类**回执类写入**必须写盘成功才回执：写失败时微信会收到「没能写入磁盘」
（不谎报已归档/已切换），名单保持原样；读不动的名单文件会被改名为 `wechat-roster.json.corrupt-<时间戳>` 留档，
不会静默覆盖掉其它工作目录的记录。

日志关键行：`workspace enabled for WeChat` / `workspace disabled for WeChat` / `resume menu sent` / `session archived` /
`session archive not persisted` / `session archive had nothing to release` / `session option target no longer listed` /
`session replace dispatched` / `session replace credited` /
`session replace credit not persisted` / `session replace cancelled by extension` / `session replace abandoned — …` /
`session replace request dropped on shutdown` / `session options cleared on disconnect` / `switch separator not delivered` /
`switch recap read` / `switch recap unavailable` /
`roster expired`（data 带 `count` / `ttlDays` / `trigger`（`startup` / `menu`）与 `labels`）/
`undelivered recorded` / `undelivered pushed` / `undelivered push failed` /
`undelivered flushed`（data 带 `trigger`（`inbound` / `refresh`）与 `count`）/ `undelivered flush failed` /
`undelivered skipped — run produced no assistant text`（本次 run 没产出正文，不进未送达）/
`undelivered skipped — run was aborted` / `undelivered skipped — bridge not connected`（断开或重登期间产出的正文没记也没推，
带 `origin` / `connected` / `recoveringSession`——排障时靠它把「压根没记」与「记了没推」分开）/
`held messages dropped` / `journal entry skipped — session ownership not proven` /
`auto-connect enabled workspace` / `auto-connect skipped — no usable stored credentials` /
`auto-connect credentials probe failed` / `auto-connect stopped before QR — re-authentication required`。

### 免确认模式（`/new` 不被 TUI 确认框拦住）

微信发起 `/new` 会走 `ctx.newSession()`，pi 随即触发 `session_before_switch`，
`confirm-destructive`、`dirty-repo-guard` 等扩展会在终端弹确认框——没人按键就**永久阻塞**。
桥靠 pi 的**免确认模式**（Agent 免确认模式，旧称「远端豁免」）避免这一点：pi 以 `--no-agent-confirm`
启动后，这些对话框按声明默认值自动放行；桥只**读**状态，既不掌握开关也不因断开而改变它。

前置条件：

1. 装了提供 `globalThis.__noAgentConfirmApi` 的扩展（如 `@zenone/pi-selector`）；桥**不依赖**该包，
   只按鸭子类型读取 `isEnabled()`。接口异常不影响微信连接，但会拒绝会话替换并给出诊断；
2. pi 启动命令带 `--no-agent-confirm`（写在 tmux 启动行 / 别名 / org `launchArgs` 里，不要每次手打）。

三种环境的行为（[ADR-0024](docs/adr/0024-decouple-session-replace-from-confirm-gate.md)）：

| 环境 | 行为 |
| - | - |
| 带了 flag 且闸门在（`on`） | 确认框按默认值自动放行，`/new` 即时生效 |
| 装了闸门但没带 flag | **明确拒绝回执**（有守卫，确有被拦风险）：`Cannot replace the session… Reason: exemption=off. Start pi with --no-agent-confirm…` |
| 根本没装闸门（`not-gated`） | 直接派发：会弹框的守卫也依赖同一个包，包不在则框不在。若真有第三方守卫弹框，微信会收到 `Session change is waiting on a TUI prompt: …`，去终端按一下即可 |

第一种是「无人值守」，第三种是「有人顺手按一下也行」——不再因为没装闸门就永久不可用。

自查与行为：

- pi 终端 `/no-agent status` → `on`（生效中）/ `suspended`（被 `/no-agent off` 临时关闭）/ `off`（未带 flag）；
  **命令不存在**说明闸门扩展根本没装（此时不应再传 `--no-agent-confirm`，pi 会以
  `Unknown option: --no-agent-confirm` 拒绝启动——flag 由该扩展注册）；
- 微信 `/status` 的 `Exemption:` 行三档：`on` / `off`（装了但没带 flag 或已被关闭）/
  `not-gated`（没装闸门）；有框在等人按时会再追加 `TUI prompt: waiting (<kind>)`；
- 生效期这是**全进程**行为：终端里人工操作对话框也一并被收口（`/no-agent off` 可立刻恢复人工确认）。

日志（`~/.pi/logs/wechat_<YYYYMMDD>.log`）关键行：`no-agent mode is on` / `no-agent mode is off` /
`session replace allowed — no confirm gate in this process`（无闸门放行）/
`tui prompt waiting for a human`（框出现，需人按）/ `session replace refused — no-agent mode is off` /
`session replace dispatched`（已受理）/ `internal command unavailable — refusing session replace` /
`session replace cancelled by extension` / `internal session command invoked without a live WeChat request`（残留请求被丢弃）。

`session replace cancelled by extension` 的 data 带 `tuiPrompted` 与 `held`：整个替换调用期间一次
`ui_prompt_start` 都没出现就不是人按的取消，而是某个 `session_before_switch` handler 直接
`{cancel:true}` 拦下的（典型成因：工作区有未提交改动让 `dirty-repo-guard` 拒绝；或守卫用了旧版
`@zenone/pi-selector` 副本，把收口返回的 `undefined` 当成了取消）。这种情形另记一条 warn
`session replace cancelled without a TUI prompt — an extension guard vetoed it`，并在微信回执后
补一句「没有弹出确认框：是扩展守卫拦下的…」，用户不必再猜「为什么没点过取消却说取消了」。

注意：`/no-agent` 是 **pi 终端的扩展命令**，微信端发它不会执行（会被当作普通消息），
微信侧请用 `/status`（需先在 `/wechat-setting` 开启）或看拒绝回执/日志。

`/new`、`/resume` 的执行入口是内部命令 `wechat-internal-session`：`newSession` / `switchSession` 只存在于命令 ctx，
桥通过 `sendUserMessage(..., { expandPromptTemplates: true })` 派发它来拿到新鲜命令 ctx。

`/reload` 同理走内部命令 `wechat-internal-reload`（`reload()` 同样只在命令 ctx 上）。这条通道还顺手避开一个死锁：
reload 会触发 `session_shutdown` 并等入站工作排空，若从入站 handler 里直接 reload，就会等自己。
该内部命令只认「30 秒内刚受理过微信 /reload」的调用，TUI 里手敲同名命令会被忽略（提示「仅由微信桥调用」），
两个内部命令都不出现在 `/help` 与 `/wechat-setting` 的命令列表里。
回执（`正在重载扩展…`）在派发**之前**发出，去重键也先落盘——重载后平台若重投这条 `/reload`，不会重载第二次。
重载会丢掉进程内状态：未回完的数字选项、切换等待中暂存的正文、排队中的 turn（文本 turn 由 journal 回放兜底，
媒体与 skill/prompt turn 依赖平台重投）。
该 API **返回 void（发后不管）**，派发完成时机不可知，因此派发后桥不再访问 ctx；
TUI 自动补全里能看到这个名字，**勿手敲**（无待处理微信请求时它只提示并返回，超过 30s 的
残留请求同样按无请求处理）。

派发前桥做两项自检：内部命令是否真以本名注册（重名会被 pi 消歧成 `wechat-internal-session:1`，
查不到就明确回执拒绝，而不是把它当普通消息送给模型烧 token）；是否已有未过期的在飞 `/new`
（第二条直接回执 `already in progress`）。`正在开启新会话…` 回执在**派发点**发出，
不依赖 handler 是否真的执行（见 `docs/adr/0014` 补充 4）。

会话替换后**旧 ctx 立即失效**：若在日志里看到
`Login failed: This extension ctx is stale …` 或 `Handler error: … stale …`，说明有代码在
`ctx.newSession()` 返回后继续使用旧 ctx（已在本版本修复，见 `docs/adr/0014` 补充 3）。

### 回文件给微信（`wechat_attach` 工具）

agent 需要把文件（图片 / 视频 / 文档）发回微信时，调用 `wechat_attach` 工具并传入本地文件路径即可；扩展会在下一轮回复里把文件随文本一起发出（按 MIME 自动路由 image / video / file）。不要只在正文里写路径——那样不会发送。

## 能力特性

- **busy 不丢消息**：一次只让一条微信消息在 pi 里处理，新消息按到达顺序排队，`agent_settled` 逐条推进，不覆盖、不丢失。
- **stop 折叠积压**：`stop` 中止当前 turn 时，排队消息折叠成历史摘要注入下一条，不逐条追过时内容。
- **不活跃超时**：轮次卡住（脚本挂起、等权限确认、模型长时间无输出）超过阈值时微信侧提示一次并附最新进度，不自动中止。
- **命令穿透可配**：`/wechat-setting` 面板按项目级/用户级（Tab 切换）+ 原生/透传/设置（←/→ 切换）两级 tab 配置，`/` 进入逐字符筛选（所有 tab 可用）；默认关、七条豁免、`/help` 与 `/refresh` 默认开；设置区另有「不活跃超时」与「名单过期淘汰」两项；持久化到 wechatbot.json。
- **欢迎语**：每次（重）连接后对某用户首条消息回发一份 `/help`，规避「无 context_token 无法主动推送」的平台限制；会话切换交接引起的重连不补发。
- **结束处理正确**：被中止（aborted）静默不回复；出错（error）回传错误摘要；正常结束才回文本。
- **优雅退出**：会话关闭时完整等待轮询停止 + `notifyStop` 完成。
- **状态可观测**：pi 状态栏显示 connected / processing +N queued / error，含排队计数与 `+N pending`（推送没成功、待补发的未送达回复）。
- **媒体收发**：图片作为视觉输入、语音转写、文件 / 视频落盘后告知 pi 路径；回复自动剥离 markdown。
- **重投去重**：同一报文（`client_id`）第二次投递直接丢弃，崩溃/重登后不会重复回复（记录落盘，跨重启有效）。落盘时机是「报文真的处理完」（turn 结算 / 命令处理完 / 积压转存**成功**），所以派发前崩溃的那条不会被误判成重复，平台重投后仍会处理一次。
- **拆包合并**：一条超过平台长度上限（约 6000 字符）的消息被切成多段时，合并成一个轮次、只回一条。
- **离线积压**：重连后补回的历史消息逐条回复；超过 20 条（按逻辑消息数算，一条被拆包的长文只算一条）则整批转存到 pi 终端 + 微信侧只推一条 `[bridge]` 通知，不逐条刷屏。
- **单例锁**：同一时刻只允许一个 pi 进程使用微信桥，第二个进程会被明确拒绝（避免双 poll 互相推进游标导致静默丢消息）。同进程内也不会起第二份传输：连接流程（含 QR 扫码等待）中再执行 `/wechat` 会被直接拒绝，提示「正在连接中」（`connect ignored — already connecting`）；只有 `/new` 之后的新实例才会接管自己的残锁。
- **时间行**：远端消息进入 prompt 时带 `[YYYY-MM-DD HH:mm:ss +08:00]`，模型能判断「这是几小时前发的」；同一会话 60 秒内只带一次。边界：一次重连投回的积压是连续派发的，所以那一批里**只有第一条**带时间行（其余落在同一个节流窗口内，见 `docs/adr/0016`）。

积压的 20 条上限按归组窗口计数：同一 SDK 投递批次不受命令或 IO 延迟截断，批次结束后再等 300ms。`/stop` 只中止活动轮次，并把发命令时已排队的轮次折入下一条普通消息；未归组的报文照常处理。

## 日志

桥接日志写到文件 `~/.pi/logs/wechat_<YYYYMMDD>.log`（不刷 TUI），格式 `ISO时间戳 LEVEL [context] 消息 {json}`。

记录内容：消息接收（含 ≤80 字符脱敏预览）、命令识别、桥未连接时丢弃消息（warn）、`sendUserMessage` 失败、回复结果、连接 / 断开 / session 过期 / SDK 错误，以及 journal 的准入与结算（`journal admitted` / `journal settled`，带 turnId 与排队深度）、队列深度跨越阈值（`queued turns rising` / `queued turns drained`）、回放（`replayed turn from journal`）。
消息完整性相关的新增事件：`message dropped — duplicate`（重投被丢弃）、`inbound message buffered`（进入拆包/积压窗口，data 带 `splitChunks / backlog / ready`）、`split batch merged`（拆包批次合并，data 带 `chunks` 与 `chars`）、`backlog overflow — archived`（积压超限转存，data 带 `count`（逻辑消息数）/ `packets` / `archivePath`）、`seen store error`、`bridge lock acquired`（data 带 `tookOver`）、`bridge lock refused`（data 带 `kind`（`held` / `unverifiable` / `corrupt` / `busy`）与持有者 pid / 启动时间；`corrupt` 表示锁文件内容解析不出来，按「无法证明」保守拒绝）、`dispatch deferred — group batch in flight`（归组批次正在派发，这期间到达的实时消息先暂存、等本批派发完再补发，保证积压不被插队）。
失败路径也留痕，别让「消息消失」无声发生：`grouped dispatch failed — message lost`（拆包/积压批次里某条派发失败，data 带 `packets`）、`backlog transfer failed`（积压转存整体失败）、`inbound buffer discarded on shutdown`（断连时归组窗口里还压着未派发报文，data 带 `splitChunks / backlog / ready / pendingPackets`）、`backlog archive write failed`（未归档，不结算去重键）、`backlog archive settlement failed`（已归档但暂存记录未结算）、`backlog TUI dispatch rejected`（已归档，但同步提交摘要失败）、`wechat turn start not confirmed`（未观察到 pi 接受该轮）、`inbound buffer dropped — bridge not connected`（归组窗口到期时桥已断，data 带 `reason` 与快照）、`dispatch failed — message lost` / `deferred dispatch failed — message lost`（立即派发 / 暂存补发抛错，已撤销去重键留给平台重投）、`deferred dispatches dropped — bridge not connected`（暂存队列在断连时被丢弃，data 带 `pendingPackets`）、`bridge lock acquire failed`（读锁文件的 IO 异常，状态栏置错并在 TUI 提示）、`bridge lock release failed`（释放单例锁失败，data 带锁路径与持有者 pid）。

重登期间到达的报文会等待 SDK 恢复和旧会话清理都完成，再正常准入；若期间主动断开，记录 `message dropped — bridge not connected` 及原因。pi 未确认启动微信 turn 时，桥会尝试回发一条 `[bridge]` 失败提示，不会把本地回复发到微信。排障时可查 `wechat turn start not confirmed` 的 `reason`（`timeout` / `local-input` / `settled`）；若失败提示也未送达，则查 `wechat failure notice not delivered`。

日志是耐久真源；`/status` 里的桥侧计数行只是当场看一眼的便利（进程内计数，重启归零）：

```
Bridge: admitted 3 · settled 3 · replayed 1 · stalled 1
```

只列非零项，顺序固定（admitted / settled / replayed / dropped / stalled）；全 0 时不显示这一行。

排障：`tail -f ~/.pi/logs/wechat_*.log` 看桥接行为；pi 会话 JSONL 看 agent 处理。

`~/.pi/agent/wechat-seen.jsonl` 是重投去重记录（每行一个 `clientId`，无消息正文），
**可安全删除**：删掉的最坏后果是平台重投的那条消息被重复回复一次，不会丢消息。
最近 500 个**已结算**键构成有界窗口；在途键单独预占，不参与淘汰或压缩。超过 2000 行时原子替换文件，坏行和写入错误记 `seen store error`。
只有 turn 结算、有结果的命令当场处理完成或积压归档成功才写入去重文件。扩展命令只确认提交（日志 `extension command submitted — completion unconfirmed`），仅在当前进程内去重，进程重启后重投可能再次执行。不会把 TUI 的发后不管调用当成送达确认。媒体或 skill/prompt 无法回复时清除内存预占，允许平台重投。
归组中的文本先写 journal 暂存记录；一条逻辑准入记录原子替换对应暂存记录。归档失败则保留暂存文本供重连回放。SDK 游标更新与桥的写盘之间仍不是同一个事务；未写入 journal 的报文不保证能恢复。
进程退出前会 `await seen.flush()`，把已结算但还排在写队列里的键落盘。
journal 的 `admitted` 记录也带 `clientIds`：崩溃回放**在启动轮询之前**就把这些键记进内存，所以首轮 poll 投回的重投报文一定被拦住，同一次重连里被平台重投的同一条报文不会被回答两次。

`~/.pi/agent/wechat-backlog-<时间戳>-<UUID>.json` 是积压超限的文字归档（新文件权限 `0600`），不会自动删除。归档成功后向 TUI 提交摘要，不触发或打断 run；如果未看到摘要，可直接打开归档。


`/status` 另有一行 `Undelivered: none | N pending — /refresh, or any WeChat message, catches up`：手机上自查
「有没有推送没成功、还在等补发」的回复（与状态栏 `+N pending` 同一口径）。注意入站报文会先补发一次，
所以只有**补发也失败**时这里才会显示 `N pending`。

`/status` 另有一行 `Origin: channel-input (wechat) | local-input (tui) | unknown`：来源以「谁派发了这次 run」为准，
**不以 prompt 文本为准**（`[wechat]` 前缀只是给人看的呈现标记，见 `docs/adr/0016`）。

### 消息完整性（真机 UAT，三轮手工验证）

三条判据都落在真机上才可信，单元测试只覆盖纯逻辑与接线：

1. **重投去重** — 让桥处于连接状态，同一条消息反复触发（最省事的办法是崩溃重启：`kill -9` pi 后重新连接，平台会把游标窗口内的消息再投一次）。
   预期：同一 `client_id` 只处理一次，日志出现 `message dropped — duplicate`，微信侧没有第二条回复。
2. **拆包合并** — 从微信发一条 **8000 字以上**的纯文本（会被平台切成两条报文）。
   预期：微信侧只收到 **一条** 回复；日志出现 `inbound message buffered` 与 `split batch merged`（`chunks: 2`），`journal admitted` 只有一条。
   反向验证：连发两条各 4500 字、间隔几秒的**独立**消息 → 必须得到两条回复（回复数 = 逻辑消息数）。
3. **离线积压** — 断开桥（pi 里 `/wechat` → Disconnect 或直接退出 pi），在手机微信里连发 21 条以上，等最晚一条也超过 60 秒再重连。
   预期：微信侧只收到一条 `[bridge] 离线期间收到 N 条消息…超过 20 条上限…`；pi 终端出现一条 `wechat-backlog` 条目（含摘要与归档文件路径），`~/.pi/agent/wechat-backlog-<时间戳>-<UUID>.json` 里有全部**文字**内容（图片 / 语音 / 文件只有占位符，不下载也不入档）；没有任何逐条回复。
   反向验证：只发 3 条再重连 → 三条各自成一轮、逐条回复。

单例锁的验证成本最低（不需要手机）：开两个 pi 进程，第二个执行 `/wechat`。
预期：第二个**不创建 bot、不扫码**，状态栏 error，提示里给出持有者 pid / 启动时间 / 锁文件路径
（`~/.wechatbot/wechat-bridge.lock`，不随 pi 配置目录变化），日志出现 `bridge lock refused`。`kill -9` 掉持有者后重新 `/wechat` 应当能直接接管（`bridge lock acquired` 且 `tookOver: true`），不需要手动删锁文件。
若锁文件损坏，或进程在更新锁时退出留下 `.gate`，桥保守拒绝连接。先确认没有进程还在使用微信桥或更新锁，再按提示移除对应文件（见 `docs/adr/0017`）。验证时也可给两个 pi 进程设置不同的配置目录，确认第二个仍被拒绝。
关停期间状态栏显示 `stopping`，日志从 `bridge stopping — waiting for SDK and inbound work` 到 `bridge stopped — SDK and inbound work drained`。后者表示旧 SDK 和桥接在途任务已收尾、已尝试释放锁；释放失败另有 `bridge lock release failed`。

自动化验证：按[仓库开发验证](../README.md#开发验证)依次在 `nodejs/`、`pi-agent/` 运行 `npm run check`。前者构建 SDK 并验证生命周期（仅替换外部 HTTP），后者检查类型与桥接事件、归组、归属和锁。

另有一条**真运行时自检**（不需要模型、不连微信、不写你的配置）：让 pi 真的加载扩展并列出它注册的命令，
没有 `Warning: Failed to load extension` 且能看到四个 `wechat*` 才算接线正常——

```bash
cd pi-agent
printf '{"type":"get_commands","id":"1"}\n' | pi --mode rpc --agent-dir "$(mktemp -d)" -e ./src/index.ts 2>/dev/null \
  | grep -o '"name":"wechat[^"]*"' | sort -u
# 期望：wechat / wechat-setting / wechat-internal-session / wechat-internal-reload
```

它比 `pi list` 强：`pi list` 只列用户级安装的包，也不保证真的调用了扩展工厂（注册错了不会报）。

本仓库不发布到 npm：桥的 `@wechatbot/wechatbot` 依赖写的是 `file:../nodejs`（同仓源码，版本线 `0.1.0`）；哪天真要发布，先改包名/scope，再把这条依赖换成 `^0.1.0`（见 `docs/adr/0001-versioning.md`）。

### UAT 前自检（30 秒）

真机上最容易翻车的一步不是功能本身，而是**跑的到底是不是新代码**——桥照常工作，只是新功能一条都不生效。
这一条本次开发就实测踩到：桥工作区装的是 `git:` 版本（远端旧代码），本地工作区改了也不加载。

在**跑桥的那个工作区**里执行：

```bash
node <仓库>/pi-agent/scripts/uat-preflight.mjs     # 或在该仓库 pi-agent/ 下 npm run uat:preflight
```

它读 `pi list`（pi 自己报的「装了什么、落在哪」），再检查那份代码里有没有本特性的文件与符号
（`roster.ts::expireSessions` / `undelivered.ts::CATCHUP_LIMIT` / `nodejs/dist/index.js`）：

| 退出码 | 含义 |
|---|---|
| 0 | 装了一份带新代码的 wechatbot，产物齐 → 可以开始 UAT |
| 1 | 装了，但**不是这份代码** → 现在跑 UAT 会看不到任何新行为 |
| 2 | 这个工作区根本没装 wechatbot（或 `pi list` 读不出来，如 `pi` 不在 PATH——输出里会说明原因） |

`git:` 安装会额外提示「本地未提交的改动不生效」，并顺带检查 `nodejs/dist` 是否比 `nodejs/src` 旧。

### UAT 读数（不用翻日志）

验收时不必用 `tail`/`grep` 自己拼判据，一条命令把三件事读出来：

```bash
cd pi-agent
npm run uat:verify                       # 今天的日志 + 当前工作区最新的会话
npm run uat:verify -- --expect-pending 1 # 顺带断言待补发条数（不符退出码 1）
npm run uat:verify -- --session <path> --date 20261213
```

输出分两段：

- **日志读数**：`roster expired` / `undelivered recorded` / `pushed` / `push failed` / `flushed` /
  `flush failed` / `skipped` 各几次、最近一次的时间；`roster expired` 还会逐条列出淘汰了谁。
- **会话读数**：从**当前分支**（leaf 沿 `parentId` 回溯，与桥的 `getBranch()` 同口径）重算
  「未送达标记 / 已送达 / 待补发」，并单独标出「正文已不在会话里（历史被裁剪，按已处理记账）」的条数。
  被 fork / rewind 放弃的分支不计入（否则会报出桥侧根本不存在的 pending）；条目没有 `id`/`parentId`
  时退回整份文件，并在输出里明说“读数范围”。
  会话按**本工作区**选（比对会话头的 `cwd`，与桥的 `sameWorkdir()` 同口径）：别的工作目录的会话不参与
  「最新」，否则读数是别人的 pending、`--expect-pending` 会莫名失败。本工作区一份都没有时才退到全局
  最新，并在输出里把那份的 cwd 打出来。

第二段是**独立读数**：它不看桥的自述，而是自己按标记与已送账单算一遍，所以能反过来核对状态栏
`+N pending` 有没有骗人。默认退出码恒为 0（这是读数不是门禁）；给了 `--expect-pending` 才校验，
条数不符或**读不到会话**（断言没执行）都返回 1。

### 名单过期淘汰与委派结果回送（真机 UAT）

这两件都无法界面 e2e，靠日志事件 + 手机端观感判定。

#### 0. 先确认跑的是哪一份代码（否则验的还是旧的 git 安装）

改动只在本地工作区时，别指望已装的 `git:...` 版本会带上它们。开发期用本地目录装：

```bash
# 1. 先装依赖（必须在仓库目录跑；pi-agent 依赖 file:../nodejs，顺序不能反）
(cd <仓库>/nodejs && npm ci)               # prepare 钩子顺带构建 dist/
(cd <仓库>/pi-agent && npm ci)

# 2. 到**跑桥的那个工作区**换掉安装源（它原来的 git 安装就记在这目录的 .pi/settings.json 里）
cd <跑桥的工作区>                           # 例如 ~/Projects/agent-workspace/wechat-workspace
pi remove git:github.com/2EN0NE/wechatbot -l --approve
pi install <仓库>/pi-agent -l --approve     # 本地目录：pi 只加载、不复制、不装依赖
```

`--approve` 不能省：项目级包配置默认不被信任，少了它会直接拒绝（`Project is not trusted`）。
**运行时也受同一套信任约束**：项目级包只在「受信任的目录」里加载，不受信任时 pi 不会报错，而是
**静默回落到只加载用户级包**——表现就是「扩展像是没装、没有 `/refresh`」。你的 `~` 目录已在
`~/.pi/agent/trust.json` 里被记为受信任（`findNearestTrustEntry` 会沿父目录向上找），所以正常情况下
不会弹 `Trust project folder?`；万一哪天真弹了，选 **trust**，否则 UAT 从第 0 步就会假失败。
`pi remove` 的 spec 要和当初装进去的一字不差；装过又删过之后**再删一次只提示
`No matching package found`**（不是错误，可忽略）。装 git 版本时 npm 会警告
`@wechatbot/wechatbot@0.1.0 (prepare: node scripts/prepare-build.mjs) … install scripts not yet covered by
allowScripts`——那是 npm 11 的脚本门禁，`nodejs/dist` 已入库，所以用不到那个钩子，警告可忽略。
装完先跑一次自检（上一节）：`npm run uat:preflight`，**退出码 0** 才说明这头跑的是新代码。
它读的就是 `pi list` 的产出——注意 `pi list` 分 `User packages:` / `Project packages:` 两段，
项目级装的在**第二段**（早先的文档说「`pi list` 只列用户级包」是错的，实测 1.9.1 两段都列）。

自检过了再看微信侧：

- pi 里 `/reload`，然后在微信发 `/help`：应能看到 **`/refresh`**；
- `/wechat-setting` → 按 **→** 两次切到「设置」区（**Tab 是切项目级/用户级，不是切分区**）：
  应多出「名单过期淘汰（天）」一项。

**不去微信也能先确认「扩展到底加载了没有」**（比发 `/help` 更快、且不依赖微信连通）：

```bash
cd <跑桥的工作区>
printf '{"type":"get_commands"}\n' | pi --mode rpc --no-session 2>/dev/null | python3 -c "
import json,sys
for line in sys.stdin:
    r=json.loads(line)
    if r.get('command')=='get_commands':
        print([c['name'] for c in r['data']['commands'] if c['name'].startswith('wechat')]); break
"
# 期望：['wechat-setting', 'wechat-internal-session', 'wechat-internal-reload', 'wechat']
```

只看到 `[]` 或什么都看不到 = 扩展没加载（先查上一段的信任约束）。注意 **`/refresh`、`/help`、`/resume`
这些不在这个列表里是正常的**：它们是**微信侧**命令，由桥自己的分类器识别，不注册成 pi 的斜杠命令；
pi 侧只注册 `wechat` 与 `wechat-setting`（外加两个内部代理命令）。

验完想回滚到 git 安装（或本地目录已不再需要）：

```bash
cd <跑桥的工作区>
pi remove <仓库>/pi-agent -l --approve
pi install git:github.com/2EN0NE/wechatbot -l --approve   # 或在你 push 之后重装以拿到新代码
```

本地目录安装**跟随工作区文件**：改完源码在 pi 里 `/reload` 就生效，不需要重装；但也意味着
`git stash` / 切分支会直接改变桥跑的东西——调试期间留意这一点。

少了任一项，说明跑的还是旧代码。另外：**跳过 `npm ci` 直接 `pi install <仓库根>` 会失败**
（`Cannot find module '@wechatbot/wechatbot'`），这不是安装方式的问题，而是「本地目录安装不装依赖」
的必然结果。

#### 1. 名单过期淘汰

> 每一步的日志判据都可以用 `npm run uat:verify` 直接读（见上一节），不必自己 grep。

- **先预演，别先惊讶**：换成本地代码后，第一次在某个工作目录起 pi 就会按真实数据淘汰一轮。
  想先知道「会清掉哪几条」，用这段只读脚本（判据与实现同一把尺子：`max(最近访问, 文件 mtime)`）：

  ```bash
  python3 - <<'PY'
  import json, os, time
  home = os.path.expanduser("~")
  # 窗口取值与实现同序（ADR-0025 D5）：项目级 > 用户级 > 默认 7 天；0 表示关闭。
  def ttl_of(path):
      try:
          with open(path, encoding="utf-8") as f:
              v = json.load(f).get("rosterTtlDays")
      except (OSError, ValueError):
          return None
      return v if isinstance(v, (int, float)) and v >= 0 else None
  project_ttl = ttl_of(os.path.join(os.getcwd(), ".pi/wechatbot.json"))
  user_ttl = ttl_of(os.path.join(home, ".pi/agent/wechatbot.json"))
  ttl_days = project_ttl if project_ttl is not None else (user_ttl if user_ttl is not None else 7)
  if ttl_days == 0:
      print("窗口已关闭（rosterTtlDays=0）：不会淘汰任何会话")
      raise SystemExit
  d = json.load(open(os.path.join(home, ".pi/agent/wechat-roster.json")))
  now, ttl = int(time.time() * 1000), int(ttl_days * 86400 * 1000)
  print(f"窗口 {ttl_days} 天（项目级 {'设' if project_ttl is not None else '未设'} / 用户级 {'设' if user_ttl is not None else '未设'}）")
  for cwd, r in d.get("workspaces", {}).items():
      gone = []
      for s in r.get("sessions", []):
          last = s.get("lastVisitedAt") or 0
          try:
              mt = int(os.path.getmtime(s["path"]) * 1000)
          except OSError:
              mt = 0
          eff = max(last, mt)
          if eff and eff < now - ttl:
              gone.append(os.path.basename(s["path"])[:38])
      total = len(r.get("sessions", []))
      print(f"{cwd}: {total} → {total - len(gone)}，会清 {len(gone)} 条")
      for g in gone:
          print("   ", g)
  PY
  ```

  只读、不改文件；想先保住某条，就在启动前把它 `lastVisitedAt` 改成 `Date.now()` 附近并 `touch` 一下会话文件。
  **只有装了扩展的那个工作目录会被淘汰**（扩展是项目级安装，别的目录根本不会加载它），所以看你自己那份输出里
  对应工作区那一行即可。写这份手册时的实测基线（2026-12-13，7 天窗口）：
  `wechat-workspace` 4 → 3（清掉 `2026-12-02…` 那条），`wechatbot` 仓库目录 4 条一条不动（那里没装扩展）。
  也就是说**这一步不做任何手工准备也会发生一次真实淘汰**（count=1），手册下面「造一条超期条目」只是让
  你看到更大一点的 count——两个都算通过。

  **实测（2026-12-13）**：切到本地代码后的第一次启动，日志出现
  `roster expired {"trigger":"startup","count":1,"ttlDays":7,…}`，手机 `/resume` 底部出现
  `已清理 1 条长期未用会话（可用 /history 找回）。`，名单 4 → 3——与本手册的预演脚本逐字对上。
- 准备（不用等一周）：先备份 `~/.pi/agent/wechat-roster.json`。挑**非当前**的一条，把
  `lastVisitedAt` 改成很久以前（例如 `1000000000000`，2001 年），**并把那条会话文件的 mtime 也改老**：

  ```bash
  touch -t 200101010000 "<该条 sessions[].path 指向的 .jsonl>"
  ```

  两步都要做：判据是 `max(最近访问, 文件 mtime)`，只改 JSON 不改文件时间时，mtime 会把这条留在名单里
  （这正是「本地 TUI 打开过也算活跃」的设计）。当前会话永不被淘汰，所以别挑它。
- 保存后重连（或在 pi 里 `/reload`——名单与配置都从磁盘重读），预期：日志出现
  `roster expired` 且 `data.trigger = "startup"`、`count ≥ 1`；
  微信发 `/resume`，菜单底部出现 `已清理 N 条长期未用会话（可用 /history 找回）。`；再发一次 `/resume`，该行消失。
- 反向验证：把窗口改成「关闭」（`/wechat-setting` → 设置区 → 名单过期淘汰 → 关闭），再触发一次 —— 日志里
  不再出现 `roster expired`，名单也不变。
- `/history` 与 `/new` 也是触发点（`data.trigger = "menu"`）：`/resume`、`/history` 在渲染前扫，
  `/new` 在判断「名单是否满额」之前扫 —— 满额时先清掉窗外的那几条，而不是直接逼你 `/archive`。
  这三个 `menu` 入口加启动那一遍，都是同一件事：不必为了「其实有位置了」去重启桥。
- 找回验证：被淘汰的会话在 `/history <会话关键词>` 里仍能检索到并切入（证明只移出名单、没删会话）。
- 本地活跃兜底：在 TUI 里打开一个「微信侧很久没碰」的会话并随便跑一轮，再触发淘汰 —— 它不该被移出
  （`mtime` 把它算作活跃）。

#### 2. 委派结果回送 / `/refresh`

> 同样：`npm run uat:verify` 会把 `recorded / pushed / push failed / flushed` 的次数与最近时间一次列出来。

- 准备：从微信让 agent 委派一件事给另一个 agent（本机用 org 的 `dispatch_task`），等到 pi 端出现结果正文。
- 预期（推送成功，最常见）：**手机会自己收到结果那条**，无需任何操作；日志出现
  `undelivered recorded` 紧跟 `undelivered pushed`，状态栏**不出现** `pending`。
- 反向验证（推送失败，不用等 token 过期）：`context_token` 在 SDK 里是**进程内缓存**（启动时从
  `~/.wechatbot/context_tokens.json` 读一次），所以**光把文件改名不会让推送失败**——必须让它重新载入：

  ```bash
  mv ~/.wechatbot/context_tokens.json ~/.wechatbot/context_tokens.json.bak
  # 然后在 pi 里 /reload（或退出 pi 再打开）；桥会按 ADR-0019 自动连回，此时缓存里没有 token
  ```

  这时再触发一次委派结果回流，`bot.send` 拿不到 `context_token` 就会抛 `NoContextError`——正是真实的
  失败路径。预期：日志 `undelivered push failed`，状态栏出现 `+N pending`，手机暂时收不到；
  然后随便发一条微信消息 —— 入站报文自带新 token，应**先**收到那条结果、**再**收到对这句话的回复，
  日志 `undelivered flushed` 且 `trigger = "inbound"`。最后把 `.bak` 改回原名（不影响上面这步：
  补发走的是入站报文自带的 token）。
- `/refresh` 验证：制造一条 `pending` 后，直接发 `/refresh` → 收到结果；再发一次 `/refresh` → 回
  「没有未送达的回复。」（推成功与补发共用同一份已送账单，不会重发）。
- 只算最后一句：让 agent 在这次 run 里先说一句「我先看一下」再做工具调用、最后给出结论 —— 手机上只该
  收到结论，不该收到「我先看一下」。
- **最常见的那种时机**：发出一条微信消息后**马上**让委派结果回流（那个 turn 的 claim 还没核销）——
  结果仍要送到。此时你会先收到 `[bridge] 消息处理失败：Pi did not start the WeChat turn`
  （那个 turn 被判未确认），紧跟结果正文；两条都不该缺，缺后者就是「结果又收不到」。
  状态栏会因此短暂显示 `error`，下一条正常回复成功后自愈。
- 不重复打扰（手工难造，自动化已覆盖，可跳过）：让一个只跑工具调用、**不产出正文**的 run 结算——
  不得把上一条已经回过的正文再推一遍；日志出现 `undelivered skipped — run produced no assistant text`。
  对应用例：`test/index.test.ts`「未认领 run 没产出正文时不推」。
- 本地输入不推：在你自己的 TUI 里跑一轮（人在终端前）——不进未送达，没有推送也没有标记。
- 取消不推：委派结果正在跑时在 TUI 里按 esc 中止它 —— 手机不该收到半截话，日志
  `undelivered skipped — run was aborted`，也不该出现待补发。
- 补发有上限（手工难造 21 条，自动化已覆盖，可跳过）：制造 21 条 `pending` 后发 `/refresh` —— 只补
  最近 20 条，再附一条 `[bridge] …再发 /refresh 会继续补发`；再发一次 `/refresh` 把剩下的补完。
  对应用例：`test/index.test.ts`「超过 20 条…」。
- 忙时不打断：pi 正在跑长任务时发 `/refresh` —— 先补发待补正文，再附一行当前进度，长任务不被打断。

### 名单过期淘汰演练（真机）

单测把 fs 与 pi 运行时都 mock 掉了，只证明「给定这份名单，淘汰逻辑怎么算」，证明不了「pi 启动时
确实调到了它、读的是哪份配置」。这个演练补那段接线：

```bash
cd pi-agent
npm run drill:roster        # 需要 PATH 里有 pi，且模型能用
```

它跑五个用例（默认 7 天 / 项目级 30 天 / 用户级关闭 / 项目覆盖用户 / 文件缺失按最近访问判），
每个都真的起一次 `pi -e src/index.ts -p "say ok"`，然后断言名单文件剩下的条数**和**日志里
`roster expired` 的行数。全部符合预期才算过。

演练在临时目录里建一份 agent 目录，并**拷入** `~/.pi/agent` 的 `auth.json` / `models*.json`
（否则 pi 连模型都起不来），不拷 `settings.json`（那会把已装扩展一起带上）；结束即删除。
模型可用 `PI_DRILL_MODEL` 覆盖（默认 `deepseek-v4.1-flash`）。

两个实测踩到的环境坑：名单的 workspace 键必须与 pi 报给扩展的 `cwd` **逐字符相等**（macOS 上
`/tmp` → `/private/tmp`，所以脚本先 `realpath` 再建目录）；agent 目录用 `PI_CODING_AGENT_DIR`
指定，`PI_AGENT_DIR` 是无效变量（`getAgentDir()` 的变量名由 APP_NAME 拼出）。

### 桥的假平台 e2e（真 pi + 真桥 + 真 SDK，只换掉微信）

前面几个演练都不碰网络。这一层把**真的 `WeChatBot`** 跑起来，只把微信平台换成本地假 HTTP 服务器
（`/ilink/bot/getupdates`、`sendmessage`、`sendtyping`、`msg/notifystart`）：

```bash
cd pi-agent
npm run drill:bridge        # 需要 PATH 里有 pi 且模型能用；会重启桥 6 次，耗时数分钟
```

十个阶段（`npm run drill:bridge`）：

| 阶段 | 做什么 | 断言 |
|---|---|---|
| 0 | RPC `get_commands` | 四个 `wechat*` 命令已注册（UAT 第 0 步的 pi 侧判据） |
| A | 假平台推一条入站 | 桥把模型正文发回平台（首条是配对欢迎语） |
| B | 把 A 的正文补记成未送达，再推一条入站 | **旧正文先补发**，再回新消息；日志 `undelivered flushed {"trigger":"inbound","count":1}` |
| C | 用 RPC 直接给 pi 一个 prompt（不是入站派生） | 桥**主动推送**这条正文；日志 `undelivered recorded` + `undelivered pushed` |
| D | 入站 `/refresh` | 补发出 `"trigger":"refresh"`；再发一次回「没有未送达的回复。」 |
| E | 让下一次发送返回 HTTP 500 | 补发失败但**保留**；`/status` 报 `Undelivered: 1 pending`，**状态栏也真的出现 `+1 pending`**（RPC 的 `setStatus` 记录，不是 mock）；下一个入站补上后状态栏与 `/status` 都回到无 pending |
| F | 入站 `/help` | 回复里列出 `/refresh`（UAT 手册第 0 步的微信侧判据） |
| G | 名单里塞一条 40 天未动的会话，重启 | 启动那次过期淘汰把它移出（`roster expired {count:1}`）；`/resume` 底部出现「已清理 1 条…（可用 /history 找回）」，再发一次消失；`/history 发布流程` 仍能检索到它 |
| H | 先造一条待补发，再让下一条推送挂在网络上并在标记落盘后插一条入站 | 同一条正文**只送一次**（推送与补发不重复；最近两条正文在本阶段出现次数 `[1,1]`） |
| I | 删掉缓存里的 `context_tokens.json` 再重启（等价于手册第 2 步「改名 + `/reload`」） | 推送失败且原因正是 `NoContextError`；随后一条入站（自带 token）把正文补上 |

隔离：全程在临时 `HOME` 里跑（`~/.wechatbot` 凭证、`~/.pi/logs` 都在临时目录），**不碰你真实的微信凭证**。

写这个演练时踩到的两件事都留在了脚本注释里：①pi 的 `getBranch()` 沿 `parentId` 回溯，往会话文件里
插条目**必须接上 `parentId`**，否则分支里只剩它自己，补发会变成 `count:0 / missing:1`；
②给「已经送达」的 entryId 补标记是空操作（已送账单共用），挑补发对象要找还没送过的那条。

### 未送达回复演练（真数据）

单测里的会话条目是手写的。如果 pi **真实写入的形态**不是那样（字段名、content 结构、有没有 `id`），
未送达功能会在生产里静默地什么都不做——状态栏不出现 pending、补发永远空手而归，而测试全绿。
这个演练直接 import `src/undelivered.ts`，对着**一份真的会话文件**断言：

```bash
cd pi-agent
npm run drill:undelivered                      # 默认取 agent 目录下最新的会话
npm run drill:undelivered -- --session <path>  # 或指定一份
```

断言四项：①每条 assistant 条目都带 `id`；②`lastAssistantEntry` 取到的是最后一条**有文本**的
assistant（纯 toolCall 条目要跳过，且与独立扫描结果一致）；③`planCatchUp` 在真实条目上按会话先后排序、
找不到正文的标记进 `missingIds`；④超上限只留最近 N 条、更早的进 `droppedIds`。

实测（本机 5780 条目 / 1383 条 assistant）：四项全过。变异验证：把「跳过没有正文的条目」去掉后，
第 ② 项立刻红（期望 `f99b15c8`，实际 `521b9352`，正文 0 字）。

### 标记写入 → 桥读回（真 pi 往返）

比上一个演练更狠的一层：单测里的 `pi.appendEntry` 是 mock，**形状是照着我自己的期待写的**。
如果真 pi 把它写成别的形状（字段名不同、包一层 payload、或根本不落会话文件），桥这边会永远读到空——
状态栏没有 pending、补发永远空手，而测试全绿。

```bash
cd pi-agent
npm run drill:roundtrip        # 需要 PATH 里有 pi，且模型能用（跑两次会话，约 10 秒）
```

它起一个只做两件事的探针扩展，让**真 pi** 跑一次会话，再用桥自己的 `readUndeliveredState` 读回那份文件：

| 模式 | 探针写了什么 | 期望桥读到 |
|---|---|---|
| `pushed` | mark + refreshed | 标记 1 / 已送 1 / **待补发 0** |
| `failed` | 只写 mark | 标记 1 / 已送 0 / **待补发 1** |

实测两种模式都符合，且条目形状确认为 `{type:'custom', customType, data}`。

### 崩溃回放演练（真机 UAT）

微信 iLink 无法做 e2e，回放能力靠两阶段断言留证。两个断言对应两件不同的事：

- **入口证据** — admit 在崩溃前真的落了盘（`journal` 里有「已准入未结算」的记录）
- **恢复证据** — 回放真的把它变成一个跑完的轮次（日志有回放事件，且它不再未结算）

只过其中一个是失败。演练会**真给微信发一条回复**（回放会真发），这是验证本身不是 bug。

```bash
cd pi-agent

# 阶段一：入口证据
#   1) 在微信里发一条带标记的消息，例如 drill-20260101
#   2) 断言它已落盘（省略 turnId 时取最近一条未结算，并打印下一步命令）
#      别等 pi 回完：这轮一旦结算，断言就没有可验证对象了（脚本会提示重发）。
npm run drill -- --check-entry

#   3) 模拟崩溃：kill -9 掉 pi 进程（不要用正常退出，那会走优雅关闭）
#   4) 重启 pi 会话并 /wechat 重连

# 阶段二：恢复证据
npm run drill -- --check-replay <turnId>
```

脚本默认读 `~/.pi/agent/wechat-journal.jsonl`（尊重 `PI_CODING_AGENT_DIR` 覆盖，与扩展侧 `getAgentDir()` 同源）与 `~/.pi/logs/wechat_<YYYYMMDD>.log`，可用 `--journal` / `--log` 覆盖；`--help` 看全部用法。

注意：`compact` 在每次重连时运行，会把已结算记录从 journal 里清掉——所以**正常收尾之后 journal 是空文件，这是对的**，不代表回放没跑过。

## 工作原理

```
微信用户（手机）
    │
    ▼
iLink API（腾讯） ←── @wechatbot/wechatbot SDK
    │
    ▼
Pi 扩展
    │
    ├── 微信消息 → 构造 turn → 入队 → pumpTurn 串行发一条给 pi
    │
    └── agent_settled → 按 stopReason 分支 → bot.reply() 发回微信
```

1. `/wechat` 创建 `WeChatBot` 实例（SDK）
2. SDK 调 iLink API 获取二维码 URL
3. `qrcode-terminal` 把二维码渲染到终端 stderr
4. 微信扫码 → 登录确认 → 凭证落盘
5. SDK 长轮询 → 收到微信消息 → 构造 turn → 入队；无 in-flight 时 `pumpTurn` 发一条给 pi（串行）
6. pi 安定（`agent_settled`）→ 取 `activeTurn` 按 stopReason 决定回复 / 静默 / 报错 → `bot.reply()` 发回 → 推进队列发下一条
7. `bot.sendTyping()` 在 pi 思考期间显示「对方正在输入中…」

## 依赖

| 包 | 用途 |
|---|---|
| `@wechatbot/wechatbot` | 微信 iLink Bot SDK——登录、轮询、发送、typing、context_token |
| `qrcode-terminal` | 终端渲染可扫描二维码 |
| `@earendil-works/pi-coding-agent` | Pi 扩展 API（peer 依赖 `"*"`，pi 自带） |
| `typebox` | 工具参数 schema（peer 依赖 `"*"`，pi 自带） |

## Pi 包说明

这是一个 [pi 包](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md)，package.json 声明了 `"keywords": ["pi-package"]` 和 `"pi": { "extensions": [...] }`。安装后 pi 自动发现扩展。
