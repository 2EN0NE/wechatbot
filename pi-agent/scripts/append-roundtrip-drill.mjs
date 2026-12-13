#!/usr/bin/env node
/**
 * 「标记写入 → 桥读回」的真 pi 往返演练（ADR-0026 D5）。
 *
 * 为什么单测不够：单测里 `pi.appendEntry` 是我自己 mock 的，我会照着自己期待的形状写。
 * 如果真 pi 把它写成别的形状（字段名不同、包一层 `payload`、或者根本不落会话文件），
 * 桥上读标记的那一侧在生产里会**永远读到空**——状态栏没有 pending、补发永远空手，
 * 而所有测试仍然是绿的。
 *
 * 做法：起一个只做两件事的探针扩展，让真 pi 跑一次会话，然后**用桥自己的 `readUndeliveredState`
 * 读回那份会话文件**：
 *
 *   pushed  模式：写 mark + 写 refreshed  → 期望 标记 1、已送 1、待补发 **0**
 *   failed  模式：只写 mark              → 期望 标记 1、已送 0、待补发 **1**
 *
 * 用法：npm run drill:roundtrip            （需要 PATH 里有 pi，且模型能用）
 *      PI_DRILL_MODEL=... npm run drill:roundtrip
 * 退出码：0 两种模式都符合；1 有断言失败。
 */
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = join(HERE, "..", "src", "undelivered.ts");
const { readUndeliveredState, pendingCount } = await import(MODULE);

const root = realpathSync(mkdtempSync(join(tmpdir(), "append-drill-")));
const agentDir = join(root, "agent");
const workspace = join(root, "ws");
mkdirSync(agentDir, { recursive: true });
mkdirSync(workspace, { recursive: true });

// 临时 agent 目录没有凭证，pi 起不来。只借必需的那几份（不拷 settings.json，免得带上用户装的扩展）。
const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const name of ["auth.json", "models.json", "litellm-models.json", "models-store.json"]) {
  const from = join(realAgentDir, name);
  if (existsSync(from)) copyFileSync(from, join(agentDir, name));
}

const probe = join(root, "probe.ts");
writeFileSync(
  probe,
  `export default function (pi: any) {
  pi.on("session_start", async () => {
    const failed = process.env.PROBE_MODE === "failed";
    const at = Date.now();
    pi.appendEntry("wechat-undelivered", { entryId: "probe-entry", at });
    if (!failed) pi.appendEntry("wechat-refreshed", { ids: ["probe-entry"], via: "push" });
  });
}
`,
);

function runPi(mode) {
  return new Promise((resolve, reject) => {
    const model = process.env.PI_DRILL_MODEL ?? "deepseek-v4.1-flash";
    const child = spawn("pi", ["-e", probe, "--model", model, "-p", "say ok"], {
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PROBE_MODE: mode },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`pi exited ${code}: ${stderr.trim().slice(0, 400)}`)),
    );
  });
}

/** 最近写的那份会话文件（每次运行都会新建一个）。 */
function newestSession() {
  const dir = join(agentDir, "sessions");
  let best;
  for (const sub of readdirSync(dir)) {
    for (const name of readdirSync(join(dir, sub))) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(dir, sub, name);
      const mtime = readFileSync(path).length; // 内容增长即可，按长度取最新
      if (!best || mtime > best.size) best = { path, size: mtime };
    }
  }
  return best?.path;
}

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✅" : "❌"} ${label}${detail ? `  ${detail}` : ""}`);
};

console.log(`演练目录 ${root}\n`);
try {
  for (const [mode, expectPending] of [["pushed", 0], ["failed", 1]]) {
    rmSync(join(agentDir, "sessions"), { recursive: true, force: true });
    await runPi(mode);
    const session = newestSession();
    const entries = readFileSync(session, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const customs = entries.filter((e) => e.type === "custom");
    const state = readUndeliveredState(entries);
    const pending = pendingCount(state);

    console.log(`模式 ${mode}`);
    check(
      customs.some((e) => e.customType === "wechat-undelivered" && e.data?.entryId === "probe-entry"),
      "真 pi 把 mark 写成 {type:'custom', customType, data.entryId}",
      JSON.stringify(customs.map((c) => c.customType)),
    );
    check(
      pending === expectPending,
      `桥读回后的待补发条数 = ${expectPending}`,
      `实际 ${pending}（标记 ${state.marks.length} / 已送 ${state.delivered.size}）`,
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\n全部符合预期" : `\n${failures} 项不符`);
process.exit(failures === 0 ? 0 : 1);
