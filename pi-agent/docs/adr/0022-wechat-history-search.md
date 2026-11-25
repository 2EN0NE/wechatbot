# 22 — 微信端历史会话检索（`/history`）与检索切入的挤位

- Status: accepted
- 相关：[ADR-0018 微信可恢复名单](0018-wechat-session-navigation.md)、[ADR-0020 微信文字选项](0020-wechat-text-options.md)、[ADR-0021 切换边界](0021-wechat-session-switch-boundary.md)、[ADR-0007 命令穿透](0007-command-passthrough.md)

## 决策

`/history [一句话]` 是微信端的**会话检索**入口：不带参数列「最近活跃的 5 个」，带参数在当前工作目录的历史会话里检索，给出最多 5 条候选，回数字即切入。

- **检索范围**：当前工作目录的全部 pi 会话（`SessionManager.list(cwd)` 的口径，与 pi 自己的 resume 选择器同源），**不含已归档会话**——归档的语义是「不能再从微信选回」（[ADR-0018](0018-wechat-session-navigation.md)），检索不能成为绕开它的后门。不跨目录：切到别的 cwd 的会话会连带改变工作目录语义，不在本次范围内。
- **打分口径**：查询切成中文二元组与英文小写词（长度 ≥ 2）；按 IDF 加权（在越多会话里出现越不值钱）、词频饱和（出现一次就足够像相关）、长会话长度惩罚（不因为「什么词都有」而通吃）、展示名命中加成。**只有分数 > 0 的才进候选**，不凑数；同分时最近活跃在前，再同则按路径稳定排序——同一份文本配同一个查询，永远同一个排序。
- **展示**：`编号. 名字（当前）· 最近活跃 · N 条记录`，命中片段另起一行（≤30 字，取首个命中处前后），用来回答「为什么它被搜出来」。片段来自用户自己的旧对话，只发给提出检索的同一个微信用户。
- **选择**：复用 [ADR-0020](0020-wechat-text-options.md) 的文字选项（阶段 `history`）：回整条纯数字且命中展示时的编号才切换，其它回复结束选择、按普通正文处理；当前会话被标 `（当前）`，选中只回执不切换。
- **名单资格**：检索命中的会话大概率不在微信可恢复名单里。切换时在**交接记账**那一步把目标纳入名单（见下条补充），写盘成功才发分隔提示、才放行等待中的正文；写盘失败沿用 [ADR-0018](0018-wechat-session-navigation.md) / [ADR-0021](0021-wechat-session-switch-boundary.md)：回执说明交接未完成、请重发，不回滚 pi 侧已完成的切换。
- **可观测**：`history search`（日志带查询预览、词条数、候选数、被归档排除数、被跨目录排除数、命中数）、`history recent list`、`history menu skipped`（会话列表读不到，用户收到「取不到会话列表」而**不是**「没搜到」）、`session list unavailable`（IO 层）、`session replace credited`（新增 `evicted` 字段）。命中片段的正文不进日志。

  `/history` 不经过 `session option target no longer listed`——检索目标本来就不要求在名单里，所以展示后目标失效不会被它捕获：已归档的目标会在**交接记账**处被 `admitSearchedSession` 判 `archived` 而拒绝，表现为 `session replace credited` 的 `credited:false` 与「交接未完成」回执（pi 侧切换不回滚）。

## 代价与已知限制

检索是**字面**匹配（二元组近似切词），近义改写、跨语言同义说法命中差；这是不引入分词器 / 向量库 / 远程模型所付的代价。大库上 `SessionManager.list()` 要扫一遍会话文件（与 pi 原生 resume 选择器同价），检索本身额外开销可忽略。挤位会减少微信侧一个可恢复名额（pi 原始会话与历史仍在，仍可在 TUI 打开）；进程内的候选编号不跨重连，重连后需重发 `/history`。

验证：[`test/session-search.test.ts`](../../test/session-search.test.ts)（切词、IDF、长度惩罚、片段窗口、空查询与空库）、[`test/roster.test.ts`](../../test/roster.test.ts)（满额挤位、永不挤当前、归档不复归）、[`test/commands.test.ts`](../../test/commands.test.ts)（`/history` 与自然语言参数、其它命令不吞参数）、[`test/session-menu.test.ts`](../../test/session-menu.test.ts)（检索/最近/没命中/取不到列表/挤位点名五类文案）、[`test/index.test.ts`](../../test/index.test.ts)「/history：自然语言检索历史会话」（最近列表、检索+片段+切入、无命中有回执、归档不进候选、取不到列表时不说成没搜到）。

## 事后补充：为什么不叫 `/session`

pi 内置 `/session` 是「查看当前会话统计」，同一个词在微信端再定义成「检索历史会话」会让词汇漂移（TUI 一个意思、微信另一个意思）。因此命令取 `/history`，`/session` 保留 pi 原义。这是命名取舍，不是能力取舍：语义上它就是「按内容找会话」，与 `/resume`（按最近访问找）互补。

## 事后补充（2026-11-26）：候选必须与当前工作目录一致

上文写「检索范围：当前工作目录的全部 pi 会话（`SessionManager.list(cwd)` 的口径）」，把「会话目录」与「会话自己的工作目录」当成了同一件事——**它们不是**。`SessionManager.list(cwd)` 只按会话**存放目录**（`~/.pi/agent/sessions/<编码后的 cwd>/`）列举，只有显式传了自定义 `sessionDir` 时才额外按每条会话头里的 `cwd` 过滤；不传时**不校验**。于是同一目录里可能躺着别的工作目录创建的会话。本仓就有一例：`worktree-security.jsonl` 头里是 `wechatbot-worktrees/security`，却和本项目会话放在一起，检索会把它当作候选。

而 pi 的 resume 语义是「在**会话自己的工作目录**里恢复它」（`pi --resume` 的文档口径；扩展侧的 `project_trust` 也会在「替换进入新工作目录」时重跑）。切过去等于换掉本进程的 cwd，而微信桥的名单、项目级配置、自动连接开关**全部按 cwd 分区**：换过去之后，那个工作目录多半没被微信启用过，桥会落进一个「不属于自己」的目录，重载后也不会自动连回来。

所以候选过滤加一条硬条件：会话头里的 `cwd`（归一化掉尾斜杠后）必须等于当前 `ctx.cwd`。头里 `cwd` 为空串的是 pi 口径里的**老会话**，无法证明来自别处 → 视为同目录，不猜也不隐藏。被排除的条数记进 `history search` 的 `cwdSkipped`，便于事后核对「为什么那条搜不到」。

回归见 [`test/index.test.ts`](../../test/index.test.ts)「跨工作目录的会话不进候选」与「头里没有 cwd 的老会话按同目录处理」。这一条也把本 ADR 的「不跨目录」从**设计意图**变成了**代码保证**：此前依赖的是「存放目录即工作目录」这个并不成立的假设。
