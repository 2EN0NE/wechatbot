# AGENTS.md — wechatbot 仓库约定

本文件是仓库级补充说明，与全局 `~/.pi/agent/AGENTS.md` 的原则合并使用。
全局原则（可观测可验证 / 先思考后编码 / 简洁优先 / 精准修改 / 目标驱动执行 / git 约束）此处不重复，仅补充本仓库特有约定。

## 文档与注释语言

- 备注、代码注释、文档（README、CONTEXT.md、ADR）**一律用中文**。
- 代码本身（标识符、类型名、字符串字面量）用英文。
- 需要英文版时放显式 `.EN` 后缀文件（如 `README.EN.MD`），主文档保持中文。

## 仓库结构与分层

多语言 monorepo，同一套 iLink 协议四个 SDK 平行实现：

- `nodejs/` — TypeScript SDK，主实现与参考（协议 / 轮询 / 发送 / typing / storage / 媒体加密）
- `python/` / `golang/` / `rust/` — 平行 SDK，对齐 nodejs 的 API 面
- `pi-agent/` — pi 扩展（微信 ↔ pi 桥接，薄桥接层）
- `docs/protocol.md`（协议）、`docs/architecture.md`（分层架构）

**分层铁律**：底层稳定性（游标持久化、指数退避、session 重登、优雅停止）由 SDK 层负责；pi-agent 只做桥接编排。能不动 SDK 就不动 SDK。

## 领域词汇与架构决策

- 领域词汇以 `pi-agent/CONTEXT.md` 为准（Turn / Active turn / Queued turn / Busy·Idle / Abort），用词保持一致，不引入同义漂移。
- 架构决策记入 `pi-agent/docs/adr/`（编号 + 中文）。已定决策默认不重议；确需推翻时显式标注。
- **仓库级**决策（版本、发布、多语言分层）记入 `docs/adr/`；两套 ADR 各自编号，不交叉借用编号。
- 深模块优先：纯逻辑抽成独立模块（如 `bridge-state.ts` / `inbound.ts`），接口即测试面；不为了「好测」把编排逻辑抽散——失去 locality 反而把真正的 bug 藏进调用点。

## 版本与发布

- 纯本地自用，**不向 npm / PyPI / crates.io 发布**；包名与 scope 仍属上游。策略见 [`docs/adr/0001-versioning.md`](docs/adr/0001-versioning.md)。
- 子包版本线已重置为 `0.1.0`；此前的子包版本不构成兼容承诺。发版要改哪几处、怎么验，见 [`.pi/skills/publish/SKILL.md`](.pi/skills/publish/SKILL.md)。
- **协议自称与包版本解耦**：`ILINK_PROTOCOL_CLIENT_VERSION` / `ChannelVersion` 是发给 iLink 网关的值，不随包版本变；改它属协议侧决策，需真机验证。
- 子包 tag 必须带前缀（`node-v*` / `py-v*` / `pi-agent-v*` / `golang/v*`）；裸 `vX.Y.Z` 只用于仓库级 release。发布工作流要求同名非空 CHANGELOG 段落，不覆盖既有 release。
- 桥对 SDK 的依赖是 `file:../nodejs`（同仓源码）；本地和 CI 都先构建 `nodejs/`，再在 `pi-agent/` 运行 `npm ci`，依赖链接到同仓构建产物。`nodejs` 的 `prepare` 钩子（`scripts/prepare-build.mjs`）会在 `npm ci`／`npm install` 时自动构建 `dist/`；没有工具链但 `dist/` 已存在时跳过（git 安装就靠这条）。契约由 `nodejs/tests/packaging.test.ts` 兑底。两个包都标了 `private: true`，但** npm 11 对非 workspace 目录不强制**它——别靠它防误发布。
- **`nodejs/dist` 入库**（`.gitignore` 对它有显式例外）：`pi install git:...` 会在 clone 出的目录跑 `npm install --omit=dev`，没有 tsc 可构建（而且 npm 11 的 allowScripts 门禁默认不跑安装脚本）。改了 `nodejs/src` 必须在**同一提交**里重建 `nodejs/dist`——CI 用 `git status --porcelain -- nodejs/dist` 把「忘了重建」变成红灯。
- **仓库根 `package.json` 是 git 安装入口**：`pi` 清单指向 `pi-agent/src/index.ts`，`dependencies`／`peerDependencies` 必须与 `pi-agent/package.json` 一致（漏一个就会装出一个起不来的桥）；由 `pi-agent/test/packaging.test.ts` 兑底。根清单不写 `devDependencies`（`--omit=dev` 下不会装，写了等于骗人）。

## pi 扩展开发注意

- 扩展 session-local、进程内、无沙箱运行；桥接长跑的前提是 pi 会话常驻。
- 目标 pi API：`@earendil-works/pi-coding-agent`（peer 依赖 `"*"`，见 ADR-0003）；工具参数 schema 从 pi 自带的 `typebox` 导入（不是 `@sinclair/typebox`）。
- 微信 iLink 平台硬限制：无消息编辑 / 流式 draft API，不要做流式实时回传。

## 测试与可观测

- JS 快速门禁与 CI 共用各包的 `npm run check`；先跑 `nodejs/`（构建并测试），再跑 `pi-agent/`（类型检查并测试）。初次配置、CI 报告位置和远程门禁设置见 [README 的开发验证](README.md#开发验证)。
- SDK 生命周期集成测试在 `nodejs/tests/client-lifecycle.test.ts`，只替换外部 HTTP 和测试存储时序；桥接回归验证归组、去重与锁释放顺序。关停可查 `bridge stopping — waiting for SDK and inbound work` / `bridge stopped — SDK and inbound work drained`。
- 测试目录与源码分离（`pi-agent/test/`，tsconfig 已 exclude）。
- 长程稳定性无法界面 e2e：靠统一状态栏（`updateStatus`，含队列计数）+ SDK 结构化日志观测。改完要能回答「桥现在什么状态、队列堆了几条」。
- 桥接侧日志复用 SDK 的 `createLogger` + 自定义 `FileTransport`，写到 `~/.pi/logs/wechat_<日期>.log`（**不要写 stderr，会刷 TUI**，见 ADR-0005）；消息文本一律 `textPreviewFor` 脱敏（≤80 字符单行）。
- 架构不变量有测试兜底（`pi-agent/test/import-graph.test.ts`）：src 内相对 import 不得成环、纯逻辑模块不得依赖带 IO 的模块。新增模块前先看这条。
- 消息完整性（去重 / 拆包 / 积压）与来源判定的语义见 ADR-0015 / 0016 / 0017；改动这些行为前先读对应的 ADR，它们各自记录了「为什么否决了看起来更自然的那条路」。
- 名单只增不减的两条例外（时间淘汰、检索挤位）见 ADR-0025 / 0022；「未认领 run 的正文怎么送到手机」见 ADR-0026（推送为主、补发兜底，但**入站补发必须排在白名单鉴权之后**——顺序反了会把委派结果发给陌生人）。
- 新增模块要按「纯逻辑 / 带 IO」登记到 `pi-agent/test/import-graph.test.ts` 的两份清单里，否则那条架构不变量对它不生效。
