# 01 — 子包版本线重置为 0.1.0，协议客户端自称与包版本解耦

- Status: accepted（2026-11-24）
- 范围：仓库级的版本与发布策略。本目录收录**仓库级** ADR；桥接扩展自身的决策在 [`pi-agent/docs/adr/`](../../pi-agent/docs/adr/)。
- 相关：[`docs/roadmap.md`](../roadmap.md) 的版本策略节、根目录 `CHANGELOG.md`、`.github/workflows/release.yml`

## 背景

本仓库是 `corespeed-io/wechatbot` 的本地 fork，只在本机自用，**不向 npm / PyPI / crates.io 发布**。上游留下了三种互不相干的"版本"：

1. **仓库级版本**（`vX.Y.Z` tag + `CHANGELOG.md` 的 `## vX.Y.Z` 段 + `release.yml` 按 tag 提取 release notes）表达产品线进度。
2. **五个子包各自的发行版本**：nodejs `2.3.0`、python `0.3.0`、rust `0.4.0`、pi-agent `0.1.3`、golang 无版本文件（靠 tag）。
3. **协议客户端自称**：nodejs 与 rust 把包版本读出来当 `channel_version` / `iLink-App-ClientVersion` / `bot_agent` 发给 iLink 网关；python 用包元数据（兜底常量恰好 `0.1.0`）；golang 硬编码 `0.1.0`（`golang/internal/protocol/api.go`）。四个 SDK 因此对同一个网关自称四个不同版本。

第 3 种语义被第 2 种绑定是历史巧合：上游那次只是"跟随 openclaw-weixin 协议同步抬一次 minor"（`d584f77`，nodejs 2.1.1→2.2.0，与 openclaw 的 2.4.6 并无对应关系），从未打算让包版本充当协议版本。这个自称既没有被文档当作兼容契约（[`docs/protocol.md`](../protocol.md) 只规定文法与 ≤256 字节），也没有证据表明网关按它做能力协商。

## 决策

**① 子包版本线重置为 `0.1.0`**：`nodejs`、`python`、`rust`、`pi-agent` 的清单统一写 `0.1.0`；`golang` 没有版本文件，用 tag `golang/v0.1.0` 表达。此前的一切子包版本（2.x / 0.4.0 / 0.3.0 / 0.1.3）**不构成兼容承诺**；`pi-agent` 由 0.1.3 到 0.1.0 属降级，接受。

**② 仓库级版本体系不动**：`vX.Y.Z` tag、`CHANGELOG.md` 的 `## v0.1.0` / `## v0.2.0` 段、`release.yml` 的提取逻辑保持原样——它们是已发生的产品线事实。重置这件事写进 `## Unreleased`，旧段只加脚注、不重写：`release.yml` 按 tag 取段作 release notes，改写旧段等于篡改已发布内容。

**③ 协议客户端自称与包版本解耦**：`channel_version` / `iLink-App-ClientVersion` / `bot_agent` 一律取自**独立常量**（本次取值 `0.1.0`），不再从 `package.json` / `CARGO_PKG_VERSION` / 包元数据推导。理由同一个字段不该被两种语义拉扯，且包版本变动不应悄悄改变发给网关的自称。断言测试兜住"不得回退到读包版本"。

**④ 不发布，0.1.0 只在本地有意义**：`@wechatbot/*` scope、PyPI `wechatbot-sdk`、crate `wechatbot`、Go module path `github.com/corespeed-io/wechatbot/golang` 都仍属上游，且这些名字下已有版本（PyPI 已有 0.1.0–0.3.0）。将来若要发布，第一件事是换 scope / 包名 / module path——那是一次独立决策，不与版本号混做。

**⑤ 桥对其依赖 SDK 用 `file:` 指向同仓源码**：本仓库不发布，registry 上根本没有 `0.1.0`（`^0.1.0` 实测 `npm error notarget`），因此 `pi-agent` 的 `@wechatbot/wechatbot` 写 `file:../nodejs`——它同时消除了「本地 `npm install` 静默装到不含 `batch:*` 旧版 SDK」这个坑（`nodejs/test/protocol-version.test.ts` 与 `AGENTS.md` 的发版清单保留该契约）。若将来真要发布，先改名/换 scope，再把这条换成 `^0.1.0`：0.x 的 caret 只允许 `0.1.x`，SDK 涨 minor 时必须同一提交改范围。

**⑥ 不引入版本同步脚本**：改动点手改，清单记进 `AGENTS.md`；等真出现发布节奏再上脚本，避免第二套真相。

## 代价与验证

- 0.x 期任何 breaking change 只抬 minor，使用方的范围必须跟着改——这是 0.1.0 的固有代价，写进发布清单。
- 降级副作用：`pi-agent` 0.1.3 → 0.1.0 会让"有新版本"的判定失效（本地/已装版本高于清单）。
- 子包 tag 一律带前缀（`node-v*` / `py-v*` / `pi-agent-v*` / `golang/v*`）。**禁止打裸 `v*`**：`v0.1.0` 已被仓库级占用，而 `release.yml` 是 "create or update"，误打会改写既有 release notes。
- 本机验证：两处 `npm ci`（证明 `package.json` 与 lock 一致）、`npm run typecheck`、全量测试、断言 `iLink-App-ClientVersion` / `bot_agent` / `channel_version` 不随包版本漂移。注意 `^0.1.0` 形式的范围在本地不可解析，验证须走 `file:../nodejs`。
- 真机验证（TODO，需手机扫码）：登录一次 + 收发各一条，确认网关对 `channel_version: 0.1.0`（`iLink-App-ClientVersion` = `0x00000100`）无异常，证据留在 `~/.pi/logs/wechat_<日期>.log`。
