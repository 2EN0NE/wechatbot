---
name: publish
description: 本仓库的版本与发布规则（纯本地自用，不发布到 npm / PyPI / crates.io）。当用户提到发版、打 tag、改版本号、或问「这些包发到哪里」时使用。
---

# 版本与发布（纯本地自用）

**本仓库不向任何公共 registry 发布。** 包名、scope、module path 都仍属上游
（`@wechatbot/*` 在 npm 上归 `agmod` / `jiwei-corespeed`；PyPI 已有 `wechatbot-sdk` 的 0.1.0–0.3.0；
Go module path 指向 `github.com/corespeed-io/wechatbot/golang`；crate `wechatbot` 同理）。
因此 `0.1.0` 只在本地有意义。决策原文见 [`docs/adr/0001-versioning.md`](../../../docs/adr/0001-versioning.md)。

`.github/workflows/` 里**没有**发布工作流（历史的 `publish-npm.yml` / `publish-pypi.yml` /
`publish-pi-agent.yml` 均已删除）。只剩：

| 工作流 | 触发 | 作用 |
|---|---|---|
| `ci.yml` | push / PR 到 main | 各语言测试 + 类型检查 |
| `release.yml` | push `v*` tag | 校验仓库级 tag 和同名非空段落，仅创建新 GitHub release |

## 改版本号（发版清单）

只有这几处需要手改，改完按下面「验证」跑一遍：

| 位置 | 字段 |
| - | - |
| `package.json`（仓库根，git 安装入口） | `version` |
| `nodejs/package.json` | `version` |
| `nodejs/package-lock.json` | 顶部 `version` + `packages[""].version`（跑 `npm install --package-lock-only` 生成） |
| `python/pyproject.toml` | `[project] version` |
| `rust/Cargo.toml` | `[package] version`（`Cargo.lock` 里的同名 entry 随构建更新） |
| `pi-agent/package.json` | `version` |
| `pi-agent/package-lock.json` | 同上（`npm install --package-lock-only`） |
| `golang/` | 无版本文件，靠 tag `golang/vX.Y.Z` |

**还有一步不能忘**：`nodejs/dist` 入库（git 安装靠它，见 AGENTS.md）。改完版本号若动了 `nodejs/src`，
先 `cd nodejs && npm run build` 再把 `nodejs/dist` 一起提交；CI 会因此变红。

**不要动**：`nodejs/src/protocol/types.ts`、`rust/src/protocol.rs`、`python/wechatbot/protocol.py`
里的 `ILINK_PROTOCOL_CLIENT_VERSION` / `CHANNEL_VERSION`、`golang/internal/protocol/api.go` 的 `ChannelVersion`。
这些是**发给 iLink 网关的协议自称**，与包版本解耦（ADR-0001）；改它属于协议侧决策，要单独验证。

## 子包 tag 与仓库级 release

- 子包 tag 一律带前缀：`node-v*` / `py-v*` / `pi-agent-v*` / `golang/v*`。
- **子包禁止打裸 `vX.Y.Z`**；该格式仅用于仓库级 release。
- 仓库级 release 只跟 `CHANGELOG.md` 的非空 `## vX.Y.Z` 段走；历史段只追加不改写。工作流拒绝覆盖已存在的 release。

## 验证

```bash
# SDK（nodejs）
cd nodejs && npm ci && npm run check

# 桥（pi-agent）：必须装同仓同提交的 SDK
cd ../pi-agent && npm ci && npm run check

# Python
cd ../python && uv run --with pytest pytest -q

# Rust（需要本地有 crate 缓存；离线环境 `--offline` 可能因缺包失败，属环境限制）
cd ../rust && cargo test
```

协议自称（wire 值）的断言在 `nodejs/tests/protocol-version.test.ts` 与
`python/tests/test_protocol_version.py`、`rust/src/protocol.rs` 的 `protocol_version_tests`。

## 将来真要发布时（前置条件，不是现在的任务）

1. 换包名 / npm scope / PyPI 名 / crate 名 / Go module path（一次独立决策）。
2. 把 `pi-agent` 的 `@wechatbot/wechatbot` 从 `file:../nodejs` 改成 `^0.1.0`（0.x caret 只允许 `0.1.x`）。
3. 重新引入发布工作流，并按 `node-v*` / `py-v*` / `pi-agent-v*` / `golang/v*` 打 tag。
4. 真机 smoke test 一次（登录 + 收发），确认网关对 `channel_version: 0.1.0` 无异常。
