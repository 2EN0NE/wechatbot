# 23 — Turn 结算记账保留去重与 Journal 的写入顺序

- Status: accepted
- 相关：[ADR-0011 持久准入与回放](0011-bridge-journal.md)、[ADR-0015 报文去重](0015-reply-count-equals-logical-messages.md)、[ADR-0021 会话切换](0021-wechat-session-switch-boundary.md)

## 决策

在 `pi-agent/src/intake.ts` 只收拢 Turn 结算的记账顺序，不改变哪些 Turn 需要结算。桥接编排仍按现有规则决定何时结算；记账模块先将报文去重键加入现有写入队列，不等待去重落盘；有 `turnId` 才调用并等待 Journal 结算。没有 `turnId` 的媒体或 skill / prompt Turn 仍排队写去重键，不写 Journal。记账模块把 Journal 写入结果交回调用方；只有写入成功才增加 `settled` 计数并记录 `journal settled`，失败沿用 `journal error`。两份记录不是原子事务，不新增写入等待、重试或回滚。

不把其他路径归并为通用的「准入／结算／放弃」：实时入口和回放的内存预占不是持久准入；切换暂存释放预占后仍可重新派发；积压转存先保存归档，再尝试结算暂存记录，即使 Journal 结算失败也照常排队写去重键；`/reload` 在调度重载前排队写键。暂存与提升、转存、回放、切换暂存、命令收尾和关停都保留各自原有的顺序与失败处理，不改 SDK 或存储格式。

## 验证

新增记账模块测试，验证无 `turnId` 仍写去重键、有 `turnId` 时先排队写键再调用 Journal，并原样返回 Journal 成功或失败的结果。保留[桥接集成测试](../../test/index.test.ts)，回归验证写入失败不记成功、回放与首轮重投不重复派发、断连和关停行为不变。运行 `cd pi-agent && npm test` 和 `npm run typecheck`；运行时仍可在 `~/.pi/logs/wechat_<日期>.log` 核对 `journal settled` 与 `journal error`，不新增日志字段。
