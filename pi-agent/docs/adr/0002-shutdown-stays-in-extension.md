# 优雅退出留在扩展层（SDK 的 stop() 保持不变）

为了等待完整优雅退出，桥保存 `bot.start()` 返回的 promise——它只有在轮询循环停止且 `notifyStop` 完成后才 resolve——并在 `session_shutdown` 里 `bot.stop()` 之后 await 它。SDK 的 `stop()` 保持 `void`。

不把 `stop()` 改成等待关停的接口：消息处理器可以在回调内请求停止，但若在回调内等待 `start()` 收尾，就会与「SDK 等待该回调退出」互相阻塞。桥在会话关停边界等待已保存的 Promise。

ADR-0017 补充了共享存储的单例锁约束：等待 `start()` 现在也涵盖批次交付、游标和 context token 写入，以及取消或结束在途重登。SDK 保证传输收尾，桥接扩展负责等待该边界后释放锁；不使用延时猜测，也不把单例锁下沉到 SDK。
