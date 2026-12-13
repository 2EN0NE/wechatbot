#!/usr/bin/env node
/**
 * UAT 读数：不用翻日志、不用猜 `+N pending` 对不对，一条命令把三件事读出来。
 *
 *   1) 名单过期淘汰：今天日志里 `roster expired` 几次、各淘汰了谁
 *   2) 未送达回复链路：`undelivered recorded` / `pushed` / `push failed` / `flushed` 各几次
 *   3) 当前待补发条数：直接读会话条目里的标记与已送账单自己算一遍（与状态栏 `+N pending` 同口径）
 *
 * 第 3 条是独立读数：它不看桥的自述，而是从会话文件重算，所以能反过来核对状态栏有没有骗人。
 *
 * 用法：
 *   node scripts/uat-verify.mjs                # 读今天的日志 + 本工作区最新的会话
 *   node scripts/uat-verify.mjs --session <path>
 *   node scripts/uat-verify.mjs --date 20261213
 * 退出码：默认 0（这是读数不是门禁）；`--expect-pending N` 不符返回 1，
 *        指定了 `--expect-pending` 却读不到会话也返回 1（断言没执行就不能报成功）。
 */
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const logDir = join(homedir(), ".pi", "logs");

const pad = (n) => String(n).padStart(2, "0");
const d = new Date();
const date =
  flag("date") ??
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
const logPath = join(logDir, `wechat_${date}.log`);

// ── 1/2：日志读数 ───────────────────────────────────────────────────────────
const EVENTS = [
  ["roster expired", "名单淘汰（一次一行，带 count/ttlDays）"],
  ["undelivered recorded", "登记未送达（先写标记再推）"],
  ["undelivered pushed", "推送成功"],
  ["undelivered push failed", "推送失败 → 留作补发"],
  ["undelivered flushed", "补发一轮（inbound / refresh）"],
  ["undelivered flush failed", "补发失败（一条失败就停）"],
  ["undelivered skipped — run produced no assistant text", "本次 run 无正文：不进未送达"],
  ["undelivered skipped — run was aborted", "run 被中止：半截话不推也不占名额"],
  ["undelivered skipped — bridge not connected", "断开/重登期间产出的正文没记也没推"],
  ["undelivered mark not persisted", "标记没落盘（这条没有兜底凭据，属退化）"],
  ["undelivered push bookkeeping failed", "推送成功但已送账单没写（下次会重发）"],
  ["undelivered flush bookkeeping failed", "补发成功但已送账单没写（下次会重发）"],
  ["bridge stopping", "优雅关停开始"],
];

console.log(`日志 ${logPath}`);
if (!existsSync(logPath)) {
  console.log("  （今天还没有日志——桥还没启动过）");
} else {
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  for (const [key, note] of EVENTS) {
    const hits = lines.filter((line) => line.includes(key));
    const last = hits.at(-1);
    const stamp = last ? last.slice(11, 19) : "";
    console.log(
      `  ${key.padEnd(24)} ${String(hits.length).padStart(3)} 次` +
        (last ? `  最近 ${stamp}Z` : "") +
        `   ${note}`,
    );
  }
  // 淘汰明细单独列出来：数量对不上时，这行能直接看出淘汰了哪几个。
  for (const line of lines.filter((l) => l.includes("roster expired"))) {
    console.log(`  ↳ ${line.slice(0, 200)}`);
  }
}

// ── 3：从会话条目重算待补发 ────────────────────────────────────────────────
const normDir = (value) => String(value ?? "").replace(/\/+$/, "");
/**
 * 目录比对的归一形式：先做 normDir，能 realpath 就再 realpath。
 *
 * macOS 上 `/tmp` → `/private/tmp`，而 pi 报给人的 cwd 是解析过的那份；不 realpath
 * 就会把本工作区自己的会话当成「另一个工作区的」，过滤反而制造噪声。
 */
const sameDir = (value) => {
  const s = String(value ?? "");
  if (!s) return "";
  try {
    return normDir(realpathSync(s));
  } catch {
    return normDir(s);
  }
};
const cwdNow = sameDir(process.cwd());

/**
 * 会话文件头里的 `cwd`（第一行 JSON）。读不到 / 解析不了 → `undefined`。
 *
 * `undefined` 的口径与 `pi-agent/src/index.ts` 的 `sameWorkdir()` 一致：老会话头里没有
 * cwd，无法证明是别处来的，就**不猜**、按本工作区算。这里只读文件开头一小段，
 * 不把整份会话（可能几 MB）读进来。
 */
function sessionCwdOf(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(64 * 1024);
    const read = readSync(fd, buf, 0, buf.length, 0);
    const head = JSON.parse(buf.subarray(0, read).toString("utf8").split("\n")[0] || "{}");
    return typeof head?.cwd === "string" ? head.cwd : undefined;
  } catch {
    return undefined; // 读不动 / 头不完整：当作「cwd 未知」，下面按本工作区算
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 会话目录里所有 `.jsonl`（按 cwd 分区，所以只能作为候选集，不能直接取最新）。 */
function sessionFiles() {
  const root = join(agentDir, "sessions");
  const files = [];
  for (const dir of existsSync(root) ? readdirSync(root) : []) {
    const sub = join(root, dir);
    if (!statSync(sub).isDirectory()) continue;
    for (const name of readdirSync(sub)) {
      if (name.endsWith(".jsonl")) files.push(join(sub, name));
    }
  }
  return files;
}

function newest(list) {
  return list.reduce((best, row) => (!best || row.mtime > best.mtime ? row : best), undefined);
}

/**
 * 本工作区最新的会话。
 *
 * 会话目录是按 cwd 分区的（`--Users-…--` 形状），取**全局**最新会读到别的目录的会话，
 * 读数就成了噪声（`--expect-pending` 会莫名失败，或更糟：恰好相等而放行）。所以先按
 * 会话头的 `cwd` 过滤；本工作区一份都没有时才退到「全局最新」，并把那份的 cwd 明确打出来。
 */
function newestSession() {
  const explicit = flag("session");
  if (explicit) return existsSync(explicit) ? { path: explicit } : undefined;
  const rows = sessionFiles().map((path) => ({
    path,
    mtime: statSync(path).mtimeMs,
    cwd: sessionCwdOf(path),
  }));
  const mine = rows.filter((row) => row.cwd === undefined || sameDir(row.cwd) === cwdNow);
  return newest(mine) ?? newest(rows);
}

const picked = newestSession();
const sessionPath = picked?.path;
if (!sessionPath) {
  console.log("\n没有找到会话文件（用 --session <path> 指定）。");
  // 显式要了断言却没东西可读：断言没执行，不能报成功（`--expect-pending` 的价值全在这里）。
  if (flag("expect-pending") !== undefined) {
    console.log("❌ 指定了 --expect-pending，但没有会话文件可读：断言未执行。");
    process.exit(1);
  }
  process.exit(0);
}
if (picked?.cwd && sameDir(picked.cwd) !== cwdNow) {
  console.log(
    `\n注意：本工作区（${process.cwd()}）没有会话文件，读数来自另一个工作区的会话（${picked.cwd}）。`,
  );
}

const marks = new Map();
const delivered = new Set();
const assistantIds = new Set();

// 只读**当前分支**（与桥的 getBranch() 同口径）：从 leaf 沿 parentId 回溯。
// 读整份文件会把被 fork / rewind 放弃的分支也数进来，报出桥侧根本不存在的 pending，
// 那就不是「独立核对」而是噪声了。
const all = [];
for (const line of readFileSync(sessionPath, "utf8").split("\n")) {
  if (!line.trim()) continue;
  try {
    all.push(JSON.parse(line));
  } catch {
    continue; // 半截行（写入中崩溃）跳过；不猜内容
  }
}
const byId = new Map(all.filter((entry) => entry.id).map((entry) => [entry.id, entry]));
const referenced = new Set(all.map((entry) => entry.parentId).filter(Boolean));
let leaf;
for (let i = all.length - 1; i >= 0; i -= 1) {
  const entry = all[i];
  if (entry.id && !referenced.has(entry.id)) {
    leaf = entry;
    break;
  }
}
const branch = [];
for (let cur = leaf; cur; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
  branch.unshift(cur);
}
const branchKnown = branch.length > 0;
const entries = branchKnown ? branch : all;

for (const entry of entries) {
  if (entry.type === "message" && entry.message?.role === "assistant" && entry.id) {
    assistantIds.add(entry.id);
  }
  if (entry.type !== "custom") continue;
  if (entry.customType === "wechat-undelivered" && entry.data?.entryId) {
    const at = Number(entry.data.at) || 0;
    const prev = marks.get(entry.data.entryId);
    if (!prev || at < prev) marks.set(entry.data.entryId, at);
  } else if (entry.customType === "wechat-refreshed") {
    for (const id of entry.data?.ids ?? []) delivered.add(id);
  }
}

const pending = [...marks.keys()].filter((id) => !delivered.has(id));
const pendingMissing = pending.filter((id) => !assistantIds.has(id));
console.log(`\n会话 ${sessionPath}`);
console.log(
  branchKnown
    ? `  读数范围：当前分支（leaf 回溯，${entries.length} 条）`
    : `  读数范围：整份文件（条目没有 id/parentId，无法回溯分支；分叉会话会多算，${entries.length} 条）`,
);
console.log(`  未送达标记 ${marks.size} 条 · 已送达 ${delivered.size} 条 · 待补发 ${pending.length} 条`);
if (pending.length > 0) {
  console.log(
    `  ↳ 其中正文已不在会话里（历史被裁剪，按已处理记账）${pendingMissing.length} 条`,
  );
}

const expect = flag("expect-pending");
if (expect !== undefined && Number(expect) !== pending.length) {
  console.log(`\n❌ 期望待补发 ${expect} 条，实际 ${pending.length} 条`);
  process.exit(1);
}
if (expect !== undefined) console.log(`\n✅ 待补发条数与期望一致（${expect}）`);
