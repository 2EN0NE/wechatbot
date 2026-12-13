#!/usr/bin/env node
/**
 * 未送达回复的**真数据演练**（ADR-0026）：拿一份真的 pi 会话文件，验证读取侧的三条假设。
 *
 * 为什么需要它：单测里的会话条目是手写的（`{type:"message", message:{role:"assistant",
 * content:[{type:"text"}]}}`）。如果 pi 真实写入的形态不是这样（字段名、content 结构、有没有 `id`），
 * 功能会在生产里**静默地什么都不做**——状态栏不出现 pending、补发永远空手而归，而测试全绿。
 *
 * 这里直接 import `src/undelivered.ts`（不复制逻辑），对着真实文件断言：
 *
 *   1) 每条 assistant 条目都有 `id`（标记靠它定位正文）
 *   2) `lastAssistantEntry` 取到的就是「最后一条**有文本**的 assistant」——纯 toolCall 条目要跳过，
 *      且它给出的 entryId 与独立扫描的结果一致
 *   3) `planCatchUp` 在真实条目上：顺序按会话先后、找不到正文的标记进 `missingIds`、
 *      超上限只留最近 N 条并把更早的放进 `droppedIds`
 *
 * 用法：npm run drill:undelivered          （默认取 agent 目录下最新的会话）
 *      npm run drill:undelivered -- --session <path.jsonl>
 * 退出码：0 全部通过；1 有断言失败；2 找不到可用会话（不是软件的错，是没数据可验）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = join(HERE, "..", "src", "undelivered.ts");
const { lastAssistantEntry, planCatchUp, readUndeliveredState } = await import(MODULE);

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};

const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

function newestSession() {
  const explicit = flag("session");
  if (explicit) return existsSync(explicit) ? explicit : undefined;
  const root = join(agentDir, "sessions");
  if (!existsSync(root)) return undefined;
  let best;
  for (const dir of readdirSync(root)) {
    const sub = join(root, dir);
    if (!statSync(sub).isDirectory()) continue;
    for (const name of readdirSync(sub)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(sub, name);
      const mtime = statSync(path).mtimeMs;
      if (!best || mtime > best.mtime) best = { path, mtime };
    }
  }
  return best?.path;
}

const sessionPath = newestSession();
if (!sessionPath) {
  console.log("找不到会话文件（可用 --session 指定）。");
  process.exit(2);
}

const entries = readFileSync(sessionPath, "utf8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return undefined;
    }
  })
  .filter(Boolean);

const assistants = entries.filter(
  (e) => e.type === "message" && e.message?.role === "assistant",
);
console.log(`会话 ${sessionPath}`);
console.log(`  条目 ${entries.length} 条，其中 assistant 消息 ${assistants.length} 条`);

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✅" : "❌"} ${label}${detail ? `  ${detail}` : ""}`);
};

// ── 1) 每条 assistant 都有 id ───────────────────────────────────────────
const missingId = assistants.filter((e) => typeof e.id !== "string" || e.id === "");
check(missingId.length === 0, "assistant 条目都带 id（标记靠它定位正文）", `缺 id ${missingId.length} 条`);

// ── 2) lastAssistantEntry 与「独立扫描」一致 ─────────────────────────────
/** 独立实现：从后往前找第一个**带文本块**的 assistant，拼它的文本。 */
function expectedLastText() {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    const blocks = Array.isArray(e.message.content) ? e.message.content : [];
    const text = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
    if (text.trim()) return { id: e.id, text: text.trim() };
  }
  return undefined;
}

const expected = expectedLastText();
const actual = lastAssistantEntry(entries);
if (!expected) {
  console.log("  （会话里没有 assistant 正文：跳过第 2、3 项）");
} else {
  check(
    actual !== undefined && actual.entryId === expected.id,
    "lastAssistantEntry 指向同一条（纯 toolCall 条目已跳过）",
    `期望 ${expected.id} / 实际 ${actual?.entryId ?? "undefined"}`,
  );
  check(
    actual?.text === expected.text,
    "取到的正文与独立扫描一致",
    `${(actual?.text ?? "").length} vs ${expected.text.length} 字`,
  );

  // ── 3) planCatchUp：真实条目 + 注入标记 ───────────────────────────────
  const textual = entries
    .filter((e) => e.type === "message" && e.message?.role === "assistant" && typeof e.id === "string")
    .filter((e) => {
      const blocks = Array.isArray(e.message.content) ? e.message.content : [];
      return blocks.some((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim());
    });
  // 取最近三条做标记；顺序断言按会话先后（不是标记写入的先后）。
  const picked = textual.slice(-3).map((e) => e.id);
  const marks = picked.map((id, i) => ({
    type: "custom",
    id: `m-${i}`,
    customType: "wechat-undelivered",
    data: { entryId: id, at: 1000 + i },
  }));
  const ghost = {
    type: "custom",
    id: "m-ghost",
    customType: "wechat-undelivered",
    data: { entryId: "does-not-exist-in-this-session", at: 999 },
  };
  const state = readUndeliveredState([...entries, ...marks, ghost]);
  const plan = planCatchUp([...entries, ...marks, ghost], state);

  check(
    plan.items.length === picked.length,
    `计划里条数正确`,
    `期望 ${picked.length} / 实际 ${plan.items.length}`,
  );
  check(
    JSON.stringify(plan.items.map((i) => i.entryId)) === JSON.stringify(picked),
    "顺序按会话先后（与标记写入顺序无关）",
    plan.items.map((i) => i.entryId).join(","),
  );
  check(
    plan.missingIds.includes("does-not-exist-in-this-session"),
    "找不到正文的标记进 missingIds（按已处理记账，不无限挂着）",
  );

  const capped = planCatchUp([...entries, ...marks], state, 2);
  check(
    capped.items.length === 2 && capped.droppedIds.length === picked.length - 2,
    "超上限只留最近 N 条，更早的进 droppedIds",
    `items=${capped.items.length} dropped=${capped.droppedIds.length}`,
  );
}

console.log(failures === 0 ? "\n全部符合预期" : `\n${failures} 项不符`);
process.exit(failures === 0 ? 0 : 1);
