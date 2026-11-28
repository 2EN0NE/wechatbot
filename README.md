# WeChatBot

<p align="center">
  <strong>微信 iLink Bot SDK for OpenClaw / AI Agent</strong><br/>
  <sub>模块化、生产级、多语言微信 iLink Bot SDK</sub>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@wechatbot/wechatbot"><img src="https://img.shields.io/npm/v/@wechatbot/wechatbot?style=flat-square&label=npm" alt="npm"></a>
  <a href="https://github.com/corespeed-io/wechatbot/blob/main/LICENSE"><img src="https://img.shields.io/github/license/corespeed-io/wechatbot?style=flat-square" alt="License"></a>
  <a href="https://github.com/corespeed-io/wechatbot"><img src="https://img.shields.io/github/stars/corespeed-io/wechatbot?style=flat-square" alt="Stars"></a>
</p>

---

[English](README.EN.MD)

5 分钟让任何 Agent 接入微信。灵感来自 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin)。

## 📦 SDK 一览

| SDK | 本地安装 | 状态 |
| ----- | ----- | ----- |
| [Node.js](nodejs/) | `cd nodejs && npm ci`（构建到 `dist/`） | ✅ 生产就绪 |
| [Python](python/) | `cd python && pip install -e .` | ✅ 生产就绪 |
| [Go](golang/) | 同仓内直接 import（module path 仍属上游） | ✅ 生产就绪 |
| [Rust](rust/) | `cd rust && cargo build` | ✅ 生产就绪 |

> **这些包名在公共 registry 上都已被上游占用**：`@wechatbot/wechatbot@2.2.0`、`wechatbot-sdk@0.3.0`、
crates.io `wechatbot@0.4.0`、Go module path 指向 `corespeed-io/wechatbot`。本仓版本线是 `0.1.0`
> 且**不向任何 registry 发布**，所以 `npm install` / `pip install` / `cargo add` / `go get` 按名字装到的是
> **另一份上游实现**——不报错，但行为与本文档描述的不同。要本仓代码请从源码安装，见
> [ADR-0001](docs/adr/0001-versioning.md)。

## ⚡ 快速开始

### Node.js

```typescript
import { WeChatBot } from '@wechatbot/wechatbot'

const bot = new WeChatBot()
await bot.login()                             // 扫码登录
bot.onMessage(async (msg) => {
  await bot.reply(msg, `Echo: ${msg.text}`)   // 自动回复
})
await bot.start()
```

### Python

```python
from wechatbot import WeChatBot

bot = WeChatBot()

@bot.on_message
async def handle(msg):
    await bot.reply(msg, f"Echo: {msg.text}")

bot.run()  # 扫码登录 + 开始监听
```

### Go

```go
bot := wechatbot.New()
bot.Login(ctx, false)
bot.OnMessage(func(msg *wechatbot.IncomingMessage) {
    bot.Reply(ctx, msg, fmt.Sprintf("Echo: %s", msg.Text))
})
bot.Run(ctx)
```

### Rust

```rust
let bot = WeChatBot::new(BotOptions::default());
bot.login(false).await?;
bot.on_message(Box::new(|msg| {
    println!("{}: {}", msg.user_id, msg.text);
})).await;
bot.run().await?;
```

## ✨ 核心功能

所有 SDK 共享以下能力：

| 功能 | 说明 |
|------|------|
| 🔐 扫码登录 | 凭证持久化，存储于 `~/.wechatbot/` |
| 📨 长轮询消息 | 可靠消息接收，自动游标管理 |
| 💬 富媒体支持 | 图片、文件、语音、视频（上传 + 下载） |
| 🔗 context_token | 自动生命周期管理，跨重启持久化 |
| ⌨️ 输入状态 | "对方正在输入中"，含 ticket 缓存 |
| 🔒 CDN 加密 | AES-128-ECB，支持双密钥格式 |
| ♻️ 会话恢复 | 会话过期（`-14`）自动重新登录 |
| 📝 智能分片 | 按自然边界拆分文本（段落 → 行 → 空格） |

### Node.js 独有功能

| 功能 | 说明 |
|------|------|
| 🧩 中间件管道 | Express/Koa 风格可组合中间件 |
| 📦 可插拔存储 | 文件、内存，或自定义（Redis、SQLite…） |
| 🎯 类型化事件 | 完整 IntelliSense 生命周期监控 |
| 📝 结构化日志 | 分级、上下文感知、可插拔传输 |
| 🏗️ 消息构建器 | `.text().image().file().build()` 链式 API |

## 👥 多租户 / 多账号

每个 Bot 实例完全隔离（独立 HTTP 客户端、事件、消息轮询器），无全局状态、不占本地端口——一个后端进程可以同时运行多个微信账号。二维码通过回调返回，可推给 Web 前端让每个用户在自己的页面上扫码：

```typescript
// 每个租户一个实例，凭证按租户隔离
const bot = new WeChatBot({
  storage: new PostgresStorage(pool, tenantId),  // 或 { storageDir: `/data/${tenantId}` }
})

await bot.login({
  callbacks: {
    onQrUrl: (url) => pushQrToWebUI(tenantId, url),  // 推给该用户的页面扫码
    onScanned: () => notify(tenantId, '已扫码，等待确认'),
    onExpired: () => refreshQr(tenantId),
  },
})
await bot.start()
```

三条注意事项：

1. **存储隔离** — 每个账号必须有独立的 `storageDir` 或存储命名空间，共用会互相覆盖凭证。
2. **单账号单实例** — 同一账号在全集群只能有一个实例轮询消息，否则游标互相覆盖；多机部署用 advisory lock 或租约表选主。
3. **重启免扫码** — 凭证已持久化，重启后 `login()` 自动恢复会话。

完整示例（含 PostgreSQL 自定义存储）见 [Node.js SDK 文档](https://github.com/jiweiyuan/wechatbot-landing)。

## 🏗 架构

```mermaid
graph TD
    A["🤖 你的 Bot 代码"] --> B["Bot Client（核心调度器）"]
    B --> C["Poller"]
    B --> D["Sender"]
    B --> E["Typing"]
    B --> F["Media"]
    C --> G["Context Store（Token 缓存）"]
    D --> G
    E --> G
    F --> G
    G --> H["Protocol / API（HTTP 调用）"]
    H --> I["Storage（凭证 & 状态持久化）"]
```

## 📖 文档

| 文档 | 说明 |
|------|------|
| [docs/protocol.md](docs/protocol.md) | iLink Bot API 协议参考 |
| [docs/architecture.md](docs/architecture.md) | 架构设计 & SDK 对比 |
| [nodejs/README.md](nodejs/README.md) | Node.js SDK 文档 |
| [python/README.md](python/README.md) | Python SDK 文档 |
| [golang/README.md](golang/README.md) | Go SDK 文档 |
| [rust/README.md](rust/README.md) | Rust SDK 文档 |
| [pi-agent/README.md](pi-agent/README.md) | Pi 扩展文档（微信 ↔ Pi 桥接） |

## 🌐 网站

双语文档网站已移至独立仓库：[jiweiyuan/wechatbot-landing](https://github.com/jiweiyuan/wechatbot-landing)

## 🤖 Pi Agent 扩展

在微信中直接与 [Pi 编程助手](https://github.com/badlogic/pi-mono) 对话 — 扫码即连。详见 [pi-agent/README.md](pi-agent/README.md)。

```bash
# 从 git 装（推荐）：仓库根的 pi 清单 + 入库的 nodejs/dist，安装侧不需要构建
pi install git:github.com/2EN0NE/wechatbot
```

安装自己的 fork 时，把 `2EN0NE/wechatbot` 换成 fork 的所有者和仓库名。启动 Pi 后执行 `/wechat` 扫码连接。
本地开发安装见 [桥接文档](pi-agent/README.md#从本仓目录安装开发用)。

**不要按名字安装**（`pi install npm:@wechatbot/pi-agent` / `pi -e npm:...`）: 拿到的是上游 0.1.3，
微信里发 `/new`、`/resume` 会毫无反应。不要单独复制 `pi-agent/`：`file:../nodejs` 依赖要求保留同仓的
`nodejs/`（含入库的 `dist/`）。细节见 [pi-agent/README.md](pi-agent/README.md#安装)。

## 🔧 Echo Bot 示例

仓库级 release 只带变更说明，**不含预编译二进制**，所以 `install.sh` / `install.ps1` 期望的
`releases/download/<tag>/wechatbot-echo-bot-<os>-<arch>` 资产并不存在，暂不可用。本地构建：

```bash
cd golang && go build -o /tmp/wechatbot-echo-bot ./examples/echo-bot
/tmp/wechatbot-echo-bot
```

## 📁 项目结构

```
wechatbot/
├── nodejs/                # Node.js SDK（TypeScript）
│   ├── src/               #   11 个模块
│   ├── tests/             #   8 个测试文件
│   └── examples/          #   4 个示例 Bot
├── python/                # Python SDK（async/aiohttp）
│   ├── wechatbot/         #   6 个模块
│   └── tests/             #   2 个测试文件
├── golang/                # Go SDK（纯标准库）
│   ├── bot.go             #   Bot 客户端
│   ├── types.go           #   类型定义
│   └── internal/          #   protocol, auth, crypto
├── rust/                  # Rust SDK
│   └── src/               #   6 个模块
├── pi-agent/              # Pi 扩展（微信 ↔ Pi 桥接）
│   └── src/               #   扩展入口 & 微信客户端
└── docs/                  # 共享文档
    ├── protocol.md        #   iLink API 协议规范
    └── architecture.md    #   架构 & SDK 对比
```

## 开发验证

安装 Node.js 22 后，从仓库根目录运行：

```bash
(cd nodejs && npm ci && npm run check)
(cd pi-agent && npm ci && npm run check)
```

可选：执行 `git config --local core.hooksPath .githooks` 启用本地 pre-push。
钩子不安装依赖，按相同顺序构建 SDK、检查桥接类型并跑两套测试；锁文件变动后请重跑 `npm ci`。

`nodejs/dist` 随 Git 安装分发（`.gitignore` 对它例外），目的是让 `pi install git:github.com/2EN0NE/wechatbot`
在安装侧无需构建工具链。改了 `nodejs/src` 就要在同一提交里重建：`cd nodejs && npm run build`；
CI 从空目录重建后检查 `git status --porcelain -- nodejs/dist`，也会拦下源码删除后遗留的旧产物。

CI 在 PR 和推送到 `main` 时运行五个组件的测试矩阵。`CI required` 汇总各组件，失败、取消或跳过都不会通过。Node.js、pi-agent 和 Python 的 JUnit 报告在 Actions 运行页的 Artifacts 保留 7 天；Go 和 Rust 的测试输出可在对应作业日志检查。作业运行超时与 runner 排队是两回事：若作业未领到 runner，请查看 Actions 注解，不能按测试失败处理。

仓库管理员需在 `main` 分支规则中要求通过 PR 合并、要求最新分支通过 `CI required`，并关闭绕过。先让此工作流在 PR 上产生一次该检查，再把它设为必选。

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=corespeed-io/wechatbot&type=Date)](https://star-history.com/#corespeed-io/wechatbot&Date)

## 📄 License

[MIT](LICENSE)
