# 优雅退出留在扩展层（SDK 的 stop() 保持不变）

- Status: accepted

为了等待完整优雅退出，桥保存 `bot.start()` 返回的 promise——它只有在轮询循环停止且 `notifyStop` 完成后才 resolve——并在 `session_shutdown` 里 `bot.stop()` 之后 await 它。SDK 的 `stop()` 保持 `void`。

不把 `stop()` 改成等待关停的接口：消息处理器可以在回调内请求停止，但若在回调内等待 `start()` 收尾，就会与「SDK 等待该回调退出」互相阻塞。桥在会话关停边界等待已保存的 Promise。

ADR-0017 补充了共享存储的单例锁约束：等待 `start()` 现在也涵盖批次交付、游标和 context token 写入，以及取消或结束在途重登。SDK 保证传输收尾，桥接扩展负责等待该边界后释放锁；不使用延时猜测，也不把单例锁下沉到 SDK。

## 事后补充（2026-11-24）：代价与验证

`stop()` 返回不代表写入结束；扩展必须保留并等待 `start()` 的 Promise，关停可能延长到在途工作收尾。用 [`test/index.test.ts`](../../test/index.test.ts) 验证：`start()` 未完成期间保持 `stopping`、不释放单例锁（见 [ADR-0017](0017-bridge-singleton-lock.md)）。
