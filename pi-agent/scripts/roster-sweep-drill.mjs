#!/usr/bin/env node
/**
 * 名单过期淘汰的**真机演练**（ADR-0025）：用真的 `pi` 二进制跑一次 `session_start`，
 * 看 TTL 配置（用户级 / 项目级 / 关闭）是否按预期把旧会话移出名单。
 *
 * 为什么需要它：单测把 fs 与 pi 运行时都 mock 掉了，只证明「给定这份名单，淘汰逻辑会怎么算」，
 * 证明不了「pi 启动时确实调到了它、且读的是哪份配置」。这个演练补的就是那段接线证据。
 *
 * 代价：每个用例真的起一次 `pi -e <扩展> -p "say ok"`（约 4 秒 + 一次极小的模型调用）。
 * 模型要能用，所以会把真实 agent 目录里的 `auth.json` / `models*.json` **拷进**临时目录
 * （只拷这几份，不拷 settings.json：那会把用户已装的扩展一起带上）。演练结束整个临时目录删除。
 *
 * 用法：npm run drill:roster        （需要 PATH 里有 pi）
 * 判据：四个用例的「剩下」与 `roster expired` 行数都要与期望一致；任一条不符退出码非 0。
 */
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION = join(HERE, "..", "src", "index.ts");
const DAY = 24 * 3600 * 1000;

// realpath 后再用：pi 报给扩展的 cwd 是解析过的（macOS 上 /tmp → /private/tmp、
// /var → /private/var），名单键必须与它逐字符相等，否则整份名单都对不上。
const root = realpathSync(mkdtempSync(join(tmpdir(), "roster-drill-")));
const agentDir = join(root, "agent");
// 临时 HOME：扩展的 `fileTransport` 按 `homedir()` 落盘（`~/.pi/logs/wechat_<日期>.log`），
// 不换 HOME 就会把演练的 `roster expired` 写进**真实**桥日志——而那份日志正是 README 的
// UAT 读数与 `npm run uat:verify` 的判据来源，演练后又不会自理（同仓 bridge-e2e-drill 也换了 HOME）。
const home = join(root, "home");
mkdirSync(agentDir, { recursive: true });
mkdirSync(home, { recursive: true });

// 临时 agent 目录里没有凭证，pi 连模型都起不来。只借「让 pi 跑起来」必需的那几份配置。
const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const name of ["auth.json", "models.json", "litellm-models.json", "models-store.json"]) {
  const from = join(realAgentDir, name);
  if (existsSync(from)) copyFileSync(from, join(agentDir, name));
}
// 名单键必须与 pi 报给扩展的 cwd 完全一致：macOS 上 /tmp 会解析成 /private/tmp。
const workspace = join(root);

const now = Date.now();
let failures = 0;

function sessionFile(label, ageDays) {
  const path = join(root, `${label}.jsonl`);
  writeFileSync(path, '{"type":"session","id":"x"}\n');
  const at = (now - ageDays * DAY) / 1000;
  utimesSync(path, at, at);
  return path;
}

/** 造名单：`entries` 里 ageDays 为 null 表示「文件不存在」（只剩 lastVisitedAt 可依据）。 */
function writeRoster(entries, { initialized = true } = {}) {
  const sessions = entries.map(([label, ageDays]) => ({
    path: ageDays === null ? join(root, `${label}.jsonl`) : sessionFile(label, ageDays),
    label,
    lastVisitedAt: now - Math.round((ageDays ?? 0) * DAY),
    messageCount: 1,
  }));
  writeFileSync(
    join(agentDir, "wechat-roster.json"),
    `${JSON.stringify(
      {
        version: 1,
        workspaces: {
          [workspace]: {
            enabled: false,
            initialized,
            sessions,
            archived: [],
            pendingDestination: false,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

function writeConfig(where, value) {
  const path =
    where === "user" ? join(agentDir, "wechatbot.json") : join(workspace, ".pi", "wechatbot.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

function logPath() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return join(
    home,
    ".pi",
    "logs",
    `wechat_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.log`,
  );
}

/** 文件不存在 = 这次运行一行日志都没写（就是 0 字节），不是错误。 */
function bytesSoFar() {
  return existsSync(logPath()) ? readFileSync(logPath(), "utf-8").length : 0;
}

function logSince(offset) {
  if (!existsSync(logPath())) return "";
  return readFileSync(logPath(), "utf-8").slice(offset);
}

function runPi() {
  return new Promise((resolve, reject) => {
    // 显式指定模型：临时 agent 目录里没有 settings.json（不拷它以免带上用户已装的扩展），
    // 不指定就会落到默认模型上。可用 PI_DRILL_MODEL 覆盖。
    const model = process.env.PI_DRILL_MODEL ?? "deepseek-v4.1-flash";
    const child = spawn("pi", ["-e", EXTENSION, "--model", model, "-p", "say ok"], {
      cwd: workspace,
      // HOME 一并换掉：桥日志落在临时目录里，不污染真实的 `~/.pi/logs`（见顶部注释）。
      env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir },
      stdio: ["ignore", "ignore", "pipe"],
    });
    // pi 起不来时把它的 stderr 带出来：没有这段，失败只剩一个退出码，排查要重跑一遍。
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`pi exited ${code}: ${stderr.trim().slice(0, 400)}`)),
    );
  });
}

function remaining() {
  const file = JSON.parse(readFileSync(join(agentDir, "wechat-roster.json"), "utf-8"));
  return file.workspaces[workspace].sessions.map((s) => s.path.split("/").pop());
}

async function caseRun(name, prepare, expectLeft, expectEvicted) {
  rmSync(join(agentDir, "wechatbot.json"), { force: true });
  rmSync(join(workspace, ".pi", "wechatbot.json"), { force: true });
  prepare();
  const logBefore = bytesSoFar();
  await runPi();
  const left = remaining();
  const ok = JSON.stringify(left) === JSON.stringify(expectLeft);
  if (!ok) failures += 1;

  // 日志证据：本次运行窗口内 `roster expired` 的行数要等于预期淘汰次数（0 次就不该有新行）。
  const expired = logSince(logBefore)
    .split("\n")
    .filter((line) => line.includes("roster expired")).length;
  const logOk = expired === expectEvicted;
  if (!logOk) failures += 1;
  console.log(
    `${ok ? "✅" : "❌"} ${name.padEnd(30)} 剩下 ${JSON.stringify(left)}` +
      `  roster expired 行 ${expired}`,
  );
}

const cases = [
  [
    "默认 7 天（10d/3d）",
    () => writeRoster([["ten-days", 10], ["three-days", 3]]),
    ["three-days.jsonl"],
    1,
  ],
  [
    "项目级 30 天（10d/40d）",
    () => {
      writeConfig("project", { rosterTtlDays: 30 });
      writeRoster([["ten-days", 10], ["forty-days", 40]]);
    },
    ["ten-days.jsonl"],
    1,
  ],
  [
    "用户级 0=关闭（100d/200d）",
    () => {
      writeConfig("user", { rosterTtlDays: 0 });
      writeRoster([["old-a", 100], ["old-b", 200]]);
    },
    ["old-a.jsonl", "old-b.jsonl"],
    0,
  ],
  [
    "用户 3 天 + 项目 30 天（5d/40d）",
    () => {
      writeConfig("user", { rosterTtlDays: 3 });
      writeConfig("project", { rosterTtlDays: 30 });
      writeRoster([["five-days", 5], ["forty-days", 40]]);
    },
    ["five-days.jsonl"],
    1,
  ],
  [
    "文件缺失按最近访问判（缺 30 天/新 1 天）",
    () => writeRoster([["missing-old", 30], ["fresh", 1]]),
    ["fresh.jsonl"],
    1,
  ],
];

console.log(`演练目录 ${root}\n`);
try {
  for (const [name, prepare, expectLeft, expectEvicted] of cases)
    await caseRun(name, prepare, expectLeft, expectEvicted);
} finally {
  // 临时目录里有拷来的凭证，无论成败都删掉。
  rmSync(root, { recursive: true, force: true });
}
console.log(failures === 0 ? "\n全部符合预期" : `\n${failures} 项不符`);
process.exit(failures === 0 ? 0 : 1);
