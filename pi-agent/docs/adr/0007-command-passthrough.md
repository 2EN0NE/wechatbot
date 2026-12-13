# 命令穿透模型：原生重实现 + 插件分级，默认关、三命令豁免

- Status: accepted
- 状态：例外集被 [ADR-0026](0026-undelivered-reply-catchup.md) 的 D6 扩展（2026-12-13）——`/refresh` 不豁免、默认开启（仍可在面板关闭）；本条「默认全关，除三条豁免与 `/help` 外」不覆盖它。

微信端「命令」不把 pi 的 /** 命令原样转发执行，因为内置命令是交互式的（弹 TUI 面板，微信用户无法作答）、扩展命令的 handler 输出走 `ctx.ui` / `pi.sendMessage` 回不到微信。桥改为分两类：

- **原生命令**（stop/esc、compact、new、status、help）：桥逐个重实现其微信行为（调 `ctx.abort` / `ctx.compact` / `ctx.newSession` / 拼状态文本）。
- **插件命令**（`getCommands()` 结果）：skill / prompt 命令直接穿透（展开成 turn，回复自然回微信）；扩展命令按「读 `sourceInfo.path` 源码无 `ctx.ui.*` 调用」启发式筛选后列出，并在面板 footer 与选项上以告警色提示「可能无回复」。桥只回执已提交，不承诺执行成功；去重只在进程内有效（ADR-0015）。

默认全关，`stop`/`esc`、`compact`、`new` 三条豁免（始终可用、灰化不可关，作为紧急中止与收尾抓手）。

配置持久化到 `wechatbot.json`：用户级 `~/.pi/agent/wechatbot.json`（每条 开/关，默认关）、项目级 `join(ctx.cwd, CONFIG_DIR_NAME, "wechatbot.json")`（每条 继承/开/关，默认继承）；生效值取项目级非「继承」值，否则落回用户级。超时阈值同文件、同继承逻辑。

为什么用三级状态而非项目级简单覆盖：三级状态能同时表达「某项目关掉某命令」与「某项目沿用全局」，与 pi 自身 `settings.json` 的全局/项目心智一致。

## 事后补充（2026-11-24）：默认值与会话操作例外

原文「默认全关」是通用默认策略，不覆盖三条豁免，也不覆盖 [ADR-0009](0009-help-user-facing.md) 指定的 `/help` 默认开启。`/status` 仍默认关闭。用 [`test/commands.test.ts`](../../test/commands.test.ts) 与 [`test/settings.test.ts`](../../test/settings.test.ts) 验证原生与插件的识别、豁免和项目设置的继承。

[ADR-0020](0020-wechat-text-options.md) 若获采纳，只有归档后去向选择期间直接输入 `/new` 才改为重发选项；这不是关闭该豁免命令，也不改变普通 `/new` 的路由。

## 事后补充（2026-11-24）：豁免命令新增 `resume` / `archive`

[ADR-0018](0018-wechat-session-navigation.md) 引入微信可恢复名单：名单满 5 个时 `/new` 拒绝并指向
`/archive`。若这两条按通用默认关闭，用户会卡在「满额但无权归档」的死局——只能去 TUI 面板开命令。
因此 `/resume`、`/archive` 加入豁免集（始终可用、不可关闭），原生命令表由五条变七条。
这不改变「默认全关」对其它命令（含 `/status`）的语义，也不把会话操作变成对话：二者的输入在
[ADR-0020](0020-wechat-text-options.md) 里与 pi 历史隔离。

## 事后补充（2026-11-25）：原生命令新增 `reload`

原生命令表由七条变八条：新增 `/reload`，语义与 pi 终端里的 `/reload` 相同（重载扩展、技能、prompt、主题、上下文文件）。理由：手机端改完 `wechatbot.json` 或换了扩展后，原本唯一的应用手段是回到 TUI 敲一次 reload；而重启 pi 才能达到同样效果，代价是把会话和微信连接一起断掉。

实现上它仍守本条的两条前提：**不是把 `/reload` 文本转发给模型**（那会变成对话、烧 token，且大概率什么也不会发生），而是经内部命令 `wechat-internal-reload` 代理到 `ctx.reload()`——`reload()` 与本条提到的 `newSession()` / `switchSession()` 一样只存在于命令 ctx。这条通道还避开一个死锁：reload 会触发 `session_shutdown` 并等待入站工作排空，若从入站 handler 里直接 `await ctx.reload()`，等的就是自己。

`/reload` 加入豁免集（恒可用、不可在 `/wechat-setting` 里关闭）：它是手机上唯一的「应用改动」抓手，且不产生对话、不占上下文。它在 `/help` 的原生命令段里照常列出（豁免不等于隐藏，用户得知道能敲什么）。两条内部命令（`wechat-internal-session` / `wechat-internal-reload`）则**对用户不可见**：既不当插件命令穿透，也不出现在 `/help` 与面板（否则用户会去敲一条只会被忽略或造成误操作的名字）；内部 reload 还只认「30 秒内刚受理过微信 `/reload`」的调用，手敲直接忽略。拒绝条件两个，都来自外部硬约束而非策略：pi 正在跑（`reload` 不能在使用中的 agent 上执行）、会话替换尚未交接完成（reload 会连带丢掉待发通知与暂存正文，见 [ADR-0021](0021-wechat-session-switch-boundary.md)）。回执在派发前发出、去重键也先落盘——重载后平台若重投这条 `/reload`，不得重载第二次。

代价（已知限制）：重载丢掉全部进程内状态——未回完的数字选项、切换等待中暂存的正文、排队中的 turn 都在旧实例里；文本 turn 有 journal 回放兜底，媒体与 skill/prompt turn 只能依赖平台重投。凭证不受影响：`~/.wechatbot/credentials.json` 与名单里的 `enabled` 都留在盘上，reload 后的 `session_start`（`reason: "reload"`）走 [ADR-0019](0019-wechat-workspace-auto-connect.md) 的自动连接，免扫码连回；若服务端要求重新认证，自动连接会就地收手并提示手动 `/wechat`。回归见 [`test/commands.test.ts`](../../test/commands.test.ts) 与 [`test/index.test.ts`](../../test/index.test.ts)「微信端 /reload」三条（空闲派发、pi 忙拒绝、会话交接中拒绝）。

## 事后补充（2026-12-13）：豁免集与默认开启集的**现状**（一处可查的清单）

本条正文与前几段事后补充是逐次追加的，读者容易停在决策段那句「三条豁免」上。以本段为准：

- **豁免集（恒可用、不可关闭）共七条**：stop/esc、compact、reload、new、resume、archive、history。
  其中 `resume` / `archive` 见上方 2026-11-24 事后补充，`reload` 见 2026-11-25 事后补充，
  `history` 随 [ADR-0022](0022-wechat-history-search.md) 加入（同属会话导航，也是名单满额时的逃生口）。
  判据是代码里的 `exempt: true`（`pi-agent/src/commands.ts`），不是任何一段正文的措辞。
- **默认开启的非豁免命令**：`/help`（[ADR-0009](0009-help-user-facing.md)）与 `/refresh`
  （[ADR-0026](0026-undelivered-reply-catchup.md) D6）。后者不豁免、可在面板关闭——它是取回
  没送到手机的回复的入口，默认关等于没做。
- 其余非豁免命令（`/status`、插件命令）仍默认关闭，项目级 `inherit` / `on` / `off` 与用户级 `on` / `off`
  的继承规则不变。

正文按 append-only 不改；本节与状态行冲突时以本节为准。回归见 `test/commands.test.ts`
（原生命令清单与 `exempt` 标记）与 `test/settings.test.ts`（默认值）。
