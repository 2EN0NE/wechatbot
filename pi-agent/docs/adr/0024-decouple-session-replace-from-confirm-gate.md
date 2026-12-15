# 24 — 会话替换不再依赖确认闸门：改用 `ui_prompt_*` 事后观测

- Status: accepted
- 状态：**已接受**（2026-11-28）
- 相关：本仓库 [`adr/0014`](0014-remote-confirm-exemption.md)（**本 ADR 推翻其 D3 的前半句**）；pi `docs/extensions.md#ui_prompt_start--ui_prompt_end`
- ⚠️ **取值映射已变**（2026-12-13，上游 ADR-0150 单段生效）：下文表格里的 `armed` 现读作 `on`，
  `licensed-idle` / `off` 合并读作 `off`（接 `__noAgentConfirmApi.isEnabled()`，见 [ADR-0014](0014-remote-confirm-exemption.md) 顶部修订）。
  判定逻辑（存在才要求生效、缺失才放行、异常一律拒绝）不变。

## 背景

ADR-0014 D3 规定：`/new`、`/resume` 切换前先查 `confirmGateMode()`，不是 `armed` 就
**直接回执拒绝**，理由是「挂起对用户表现为『发了 /new 没反应』，比明确拒绝更差」。

真机暴露了这个决策的代价：`exemption=off` 时**所有**会话导航（`/new`、`/resume` 选中、
`/archive` 归档后去向）永久不可用。而 `off` 有两种成因，桥无法区分：

1. 闸门接口存在但没带 `--no-agent-confirm`（有守卫扩展，确有被拦风险）；
2. **闸门接口根本不存在**——此时会弹框的守卫也一起不存在（见下），完全没有被拦风险。

成因 2 下拒绝是纯假阳性。判定之所以做不出，是因为 `confirmGateMode()` 把两种成因都折叠成 `"off"`。

### 成因 2 为什么可以安全放行

会弹 `session_before_switch` 确认框的扩展，是从同一个本地包 import 的：

```ts
// confirm-destructive.ts:13 / dirty-repo-guard.ts:9
import { showConfirmDestructive, showSelect } from '@zenone/pi-selector';
```

`@zenone/pi-selector` 未发布（`npm view` 404），缺失时这两个扩展**加载即失败**，
`session_before_switch` 上没有任何会弹框的 handler。也就是说：**弹框源与豁免提供者是同一个包。**
包不在 ⇒ 框不在。

## 决策

### D1 判定从「事前授权」改为「事前授权 + 事后观测」

`confirmGateMode()` 仍返回三态；`confirmGateAbsent()` 读取同一次探测的缺失判定。
只有确认接口未发布才放行；不能把形状不符或探测异常当成未安装。`replaceRefusal()` 改为：

| 接口存在性 | 闸门模式 | 行为 |
| - | - | - |
| 存在 | `armed` | 放行（不变） |
| 存在 | `licensed-idle` / `off` | **拒绝**（不变：有守卫、无人授权，这是真风险） |
| 不存在 | `off` | **放行派发**，改由 D2 观测兜住 |
| 形状不符或探测异常 | `off` | **拒绝**，回执指出接口异常 |

### D2 `ui_prompt_start` / `ui_prompt_end` 作为「框真的出现了」的证据

pi 1.6 起提供这两个**通知型**生命周期事件（`docs/extensions.md`：包住 `ctx.ui.select/confirm/
input/editor/custom`，带 `kind` 与 `title`，不可取消）。桥仅在 `newSession()` 或
`switchSession()` 调用未返回时转发 `ui_prompt_start`；排队或重连期间的提示框不归到本次替换：

- 构造微信回执 `Session change is waiting on a TUI prompt: "<title>" appeared in the pi terminal…`；
- 日志 `tui prompt waiting for a human`（含 `kind` 与是否正在调用替换，不记录标题）；
- 每个框只提醒一次（`tuiPromptNotified`），`ui_prompt_end` 复位。

即：最坏情况从「永久不可用」降级为「需要在终端按一次键，**且微信侧知道原因**」。
ADR-0014 真正否决的是**静默挂起**，不是「有回执的等待」。

### D3 回执走 SDK 的 bot，不碰 ctx

框出现时可能已经在 `newSession()` 里，事件 ctx 随时失效（ADR-0014 补充 1）。
`sendTextReply` 只用 bot 对象，符合既有约束。

### D4 `/status` 区分「没装闸门」与「装了没授权」

`Exemption:` 行增加一档 `not-gated — no confirm-gate extension; session replace relies on
ui_prompt alerts`，排障时不必读代码就能判断属于哪种成因。框正在等待时追加
`TUI prompt: waiting (<kind>)`。

## 不做的事

- **不伪造闸门接口**（自己往 `globalThis.__confirmGateApi` 挂一个 hasLicense=true 的桩）：
  语义上是撒谎，且守卫是 `import` 而非读全局，桩对它无效。
- **不改 `confirmGateMode()` 的三态**：它对齐 selector 的 `status().mode`，扩枚举会牵动
  文案、面板与既有用例。
- **不做通用 `ui_prompt_start` 转发**（任何框都推微信）：TUI 侧人工操作会被刷屏。
  目前只覆盖会话替换在飞的情形；`/compact` 等路径的同类问题留待观察（见残余风险）。
- **不给等待加自动超时/自动取消**：取消是 pi 的对话框契约（返回值是人的选择），
  桥不能代答；`stop` 也不该被解释为「取消切换」。

## 后果与残余风险

- 无闸门环境下 `/new`、`/resume`、`/archive` 恢复可用；**有第三方守卫直接调 `ctx.ui.select()`**
  （不依赖 selector）时会真的停在终端等按键——微信收到回执，能看见、能自救。
- 新建和切换都暂存等待期间收到的正文；只有目标会话记账成功且交接回执送达后才放行。
  取消时丢弃暂存正文并请用户重发，不改投旧会话。若始终无人按键，暂存会继续累积。
- 取消要区分「人在终端按的」与「没人按、被守卫直接拦下的」：后者不是对话框契约的产物，而是
  某位 `session_before_switch` handler 自己 `{cancel:true}`（典型：工作区脏、或守卫依赖的旧版
  selector 把收口返回的 `undefined` 当取消）。靠「本次替换期间是否出现过 `ui_prompt_start`」区分：
  没出现过就在日志里单独记一条 warn、并在回执里补出成因与下一步（ADR-0024 只新增观测，不代答取消）。
- 切换的终端提示成功送达后才取消两秒备用提醒；若首次发送失败且终端仍在等待，备用提醒也会说明需要终端操作。
- Pi 宿主的失效工作目录选择器不发 `ui_prompt_*`。调用 `switchSession` 前检查目标工作目录；
  无法读取或目录已失效时明确回执失败，不打开宿主选择器。
- 无人值守且存在第三方守卫时仍会卡住：这是「没有豁免机制」的固有代价，不是回归。
- 若 pi 未来把 `ui_prompt_*` 改成可取消或移除，D2 退化为「无回执的等待」——
  `replaceRefusal()` 的 D1 分支不依赖它，功能不会因此不可用。

## 验证

- `test/confirm-gate.test.ts`：无接口才算缺失，形状不符返回 `off` 但不放行。
- `test/index.test.ts`「无闸门接口时的会话替换（ADR-0024）」：
  1. 无接口 → `/new` 放行并触达 `commandCtx.newSession`（旧行为是拒绝）；
  2. 无接口 + 替换在飞时弹框 → 微信收到 waiting 回执，且不误判为失败；
  3. 无接口 + 无替换在飞时弹框 → **不发**回执（避免 TUI 操作刷微信）；
  4. 接口存在但未 armed 或探测报错 → 仍拒绝；
  5. 替换还在排队时出现提示框 → 不误发替换回执；
  6. 没出现过提示框的取消 → 回执附「没弹出确认框」那句，日志带 `tuiPrompted: false` 与守卫 warn；
  7. 弹过框后取消（人在终端按的） → 不附那句，日志带 `tuiPrompted: true`。
- 手工：无 selector 的机器上 `/new` 直接成功；用独立的测试守卫在 `session_before_switch`
  调用 `ctx.ui.confirm()`，再从微信发送 `/new`，应在终端等按键且微信收到 waiting 回执。
- 日志判据：`session replace allowed — no confirm gate in this process`（放行）、
  `tui prompt waiting for a human`（框出现）。