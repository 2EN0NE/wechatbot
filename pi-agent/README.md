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

远端豁免有独立的前置条件，见下文[远端豁免](#远端豁免new-不被-tui-确认框拦住)。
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
| `/status` | 查询模型、token、成本、上下文占用、名单占用 | 关 |
| `/help` | 说明 + **基础命令**（桥恒有）+ **当前项目可用的技能 / 插件命令**（随项目与扩展变化）两段清单 | 开 |
| 插件命令（`/skill:*`、prompt 模板、非交互扩展命令） | 穿透到 pi 执行，skill/prompt 的回复自然回微信 | 关 |

`stop`/`esc`、`compact`、`reload`、`new`、`resume`、`archive` 恒可用、不可关闭（名单满额时只能靠归档腾位，关掉会让 `/new` 彻底不可用）；`/help` 默认开（发现入口），其余命令默认关闭。在 pi 终端执行 `/wechat-setting` 打开面板，按「项目级 / 用户级」作用域 + 「原生 / 透传 / 设置」分区逐个配置；按 `/` 可逐字符筛选当前分区快速定位。

每次（重）连接后，某微信用户发来**第一条消息**时会先收到一份 `/help` 欢迎语（同一连接期内每用户一次）；连接时 pi 终端也会显示一份。由会话替换交接（`/resume`、`/archive` 去向、`/new`）引起的重连不补发——分隔提示与切换回执已经交代了上下文。

### 不活跃超时

pi 处理一个轮次时若超过阈值（默认 60 秒，可在 `/wechat-setting` 配置）无任何进展（无消息/工具更新），桥会向微信发送一次提示，附上最新流式回复文本，说明「长任务仍在跑属正常、不回复即继续等待」，并提示可发送 `stop` 中止；不自动中止。每轮至多提示一次。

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
`held messages dropped` / `journal entry skipped — session ownership not proven` /
`auto-connect enabled workspace` / `auto-connect skipped — no usable stored credentials` /
`auto-connect credentials probe failed` / `auto-connect stopped before QR — re-authentication required`。

### 远端豁免（`/new` 不被 TUI 确认框拦住）

微信发起 `/new` 会走 `ctx.newSession()`，pi 随即触发 `session_before_switch`，
`confirm-destructive`、`dirty-repo-guard` 等扩展会在终端弹确认框——没人按键就**永久阻塞**。
桥通过「远端豁免」避免这一点：pi 以 `--unattended-confirm` 启动授予许可，桥在微信连接就绪时
`arm("wechat")` 占用豁免，断开即释放；占用期间这些对话框按声明默认值自动放行。

前置条件（两条都满足才是「无需人值守」）：

1. 装了提供 `globalThis.__confirmGateApi` 的扩展（如 `@zenone/pi-selector`）；桥**不依赖**该包，
   只按鸭子类型读取。接口异常不影响微信连接，但会拒绝会话替换并给出诊断；
2. pi 启动命令带 `--unattended-confirm`（写在 tmux 启动行 / 别名 / org `launchArgs` 里，不要每次手打）。

三种环境的行为（[ADR-0024](docs/adr/0024-decouple-session-replace-from-confirm-gate.md)）：

| 环境 | 行为 |
| - | - |
| 两条都满足（`armed`） | 确认框按默认值自动放行，`/new` 即时生效 |
| 装了闸门但没带 flag | **明确拒绝回执**（有守卫，确有被拦风险）：`Cannot replace the session… Reason: exemption=off. Start pi with --unattended-confirm…` |
| 根本没装闸门（`not-gated`） | 直接派发：会弹框的守卫也依赖同一个包，包不在则框不在。若真有第三方守卫弹框，微信会收到 `Session change is waiting on a TUI prompt: …`，去终端按一下即可 |

第一种是「无人值守」，第三种是「有人顺手按一下也行」——不再因为没装闸门就永久不可用。

自查与行为：

- pi 终端 `/unattended status` → `armed`（微信连接中）/ `licensed-idle`（有许可未连接）/ `off`（未授权）；
  **命令不存在**说明闸门扩展根本没装（此时不应再传 `--unattended-confirm`，pi 会以
  `Unknown option: --unattended-confirm` 拒绝启动——flag 由闸门扩展注册）；
- 微信 `/status` 的 `Exemption:` 行四档：`armed` / `licensed-idle` / `off`（装了没授权）/
  `not-gated`（没装闸门）；有框在等人按时会再追加 `TUI prompt: waiting (<kind>)`；
- 占用期间这是**全进程**行为：终端里人工操作 selector 也被自动放行（`/unattended disarm` 可立刻恢复）。

日志（`~/.pi/logs/wechat_<YYYYMMDD>.log`）关键行：`confirm gate armed` / `confirm gate disarmed` /
`confirm gate disarm failed` / `session replace allowed — no confirm gate in this process`（无闸门放行）/
`tui prompt waiting for a human`（框出现，需人按）/ `session replace refused — unattended exemption not armed` /
`session replace dispatched`（已受理）/ `internal command unavailable — refusing session replace` /
`session replace cancelled by extension` / `internal session command invoked without a live WeChat request`（残留请求被丢弃）。

注意：`/unattended` 是 **pi 终端的扩展命令**，微信端发它不会执行（会被当作普通消息），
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
- **命令穿透可配**：`/wechat-setting` 面板按项目级/用户级（Tab 切换）+ 原生/透传/设置（←/→ 切换）两级 tab 配置，`/` 进入逐字符筛选（所有 tab 可用）；默认关、三条豁免、`/help` 默认开；持久化到 wechatbot.json。
- **欢迎语**：每次（重）连接后对某用户首条消息回发一份 `/help`，规避「无 context_token 无法主动推送」的平台限制；会话切换交接引起的重连不补发。
- **结束处理正确**：被中止（aborted）静默不回复；出错（error）回传错误摘要；正常结束才回文本。
- **优雅退出**：会话关闭时完整等待轮询停止 + `notifyStop` 完成。
- **状态可观测**：pi 状态栏显示 connected / processing +N queued / error，含排队计数。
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

自动化验证：按[仓库开发验证](../README.md#开发验证)依次在 `nodejs/`、`pi-agent/` 运行 `npm run check`。前者构建 SDK 并验证生命周期（仅替换外部 HTTP），后者检查类型与桥接事件、归组、归属和锁。本仓库不发布到 npm：桥的 `@wechatbot/wechatbot` 依赖写的是 `file:../nodejs`（同仓源码，版本线 `0.1.0`）；哪天真要发布，先改包名/scope，再把这条依赖换成 `^0.1.0`（见 `docs/adr/0001-versioning.md`）。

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
