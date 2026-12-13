#!/usr/bin/env node
/**
 * 桥的**假平台 e2e**：真 pi + 真桥扩展 + 真 SDK + 真 HTTP，只把微信平台换成假服务器。
 *
 * 为什么需要：`pi-agent/test/` 里的 bot 是 mock 的——它证明「代码怎么用它」，不证明
 * 「它真的会那么回话」。这里跑的是**真的 `WeChatBot`**：登录读凭证、长轮询、解析报文、
 * 回 `/sendmessage`，全部走真实代码路径，只有 HTTP 对端是本地假服务器。
 *
 * 十个阶段（阶段 0 + A–I），覆盖 ADR-0025 / 0026 在各条链路上的**用户可见面**：
 *
 *   阶段 0：扩展真的被 pi 加载并注册了 wechat / wechat-setting（UAT 手册第 0 步的 pi 侧判据）。
 *   阶段 A：假平台推一条入站 → 桥把它交给 pi → 模型回一句 → 桥 `bot.reply` → 假平台收到正文。
 *           用来证明「入站 → 回复」这条基座路径在真桥里是通的（否则后面全是空谈）。
 *   阶段 B：把阶段 A 里那条 assistant 正文**补记成未送达**（在会话文件末尾追加一条
 *           `wechat-undelivered`），再用 `-c` 续同一个会话起一次：期望假平台**先**收到那条旧正文
 *           （补发），**再**收到对新的入站消息的回复，且日志有
 *           `undelivered flushed {"trigger":"inbound","count":1}`（ADR-0026 D3 的兜底层）。
 *   阶段 C：无入站派生的 run 结算 → 主动推送（`recorded` + `pushed`，无 `push failed`）。
 *   阶段 D：`/refresh` 触发补发，再发一次回「没有未送达的回复」。
 *   阶段 E：让下一次发送失败 → 标记保留 → `/status` 报 `Undelivered: 1 pending` → 下一个入站补上。
 *   阶段 F：`/help` 列出 `/refresh`（UAT 手册第 0 步的微信侧判据）。
 *   阶段 G：过期淘汰的用户可见面：`roster expired` → `/resume` 脚注（只出现一次）→ `/history` 仍可找回。
 *   阶段 H：推送在飞时来一条入站 → 同一段正文不能被补发重发一遍（ADR-0026 的重复投递竞态）。
 *   阶段 I：缓存里没有 `context_token` → 推送抛 `NoContextError` → 入站自带 token 补上。
 *
 * 覆盖边界：拆包合并 / 重投去重 / 排队推进 / 未确认 turn 这四条入站路径**不在这里**，
 * 只有 `test/index.test.ts` 的单测；要声称有台架证据，得先给它们加阶段。
 *
 * 隔离：整个过程在临时 HOME 里跑（`~/.wechatbot` 凭证、`~/.pi/logs` 日志全在临时目录），
 * 不碰你真实的微信凭证与会话。模型要能用，所以会拷 `auth.json` / `models*.json`。
 *
 * 用法：npm run drill:bridge        （需要 PATH 里有 pi 与可用模型；要重启桥 6 次，耗时数分钟）
 *      PI_DRILL_MODEL=... npm run drill:bridge
 * 退出码：0 全部阶段符合预期；1 有断言失败（或中途超时）。
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION = join(HERE, "..", "src", "index.ts");
const MODEL = process.env.PI_DRILL_MODEL ?? "deepseek-v4.1-flash";
const USER = "user@im.wechat";
const BOT_USER = "bot@im.wechat";

const root = realpathSync(mkdtempSync(join(tmpdir(), "bridge-drill-")));
const home = join(root, "home");
const agentDir = join(root, "agent");
const ws = join(root, "ws");
for (const dir of [home, agentDir, ws, join(home, ".wechatbot")]) mkdirSync(dir, { recursive: true });

// 模型凭证：临时 agent 目录里没有这些，pi 起不来。
const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const name of ["auth.json", "models.json", "litellm-models.json", "models-store.json"]) {
  const from = join(realAgentDir, name);
  if (existsSync(from)) copyFileSync(from, join(agentDir, name));
}

// ── 假微信平台 ────────────────────────────────────────────────────────────
const received = []; // 平台收到的 sendmessage 正文
let queue = []; // 待投给桥的入站报文
let connected = false;
let seq = 0;
let failNextSends = 0; // >0 时下一次 sendmessage 返回 500（演练补发失败那一支）
let holdNextSendMs = 0; // >0 时下一次 sendmessage 先记账、延迟这么久再响应（演练「在飞」竞态）

const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const send = (obj, delay = 0) =>
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      }, delay);

    if (req.url?.endsWith("/msg/notifystart")) {
      connected = true;
      return send({ ret: 0 });
    }
    if (req.url?.endsWith("/msg/notifystop")) return send({ ret: 0 });
    if (req.url?.endsWith("/sendmessage")) {
      if (holdNextSendMs > 0) {
        const wait = holdNextSendMs;
        holdNextSendMs = 0;
        try {
          const parsed = JSON.parse(body);
          const text = (parsed.msg?.item_list ?? [])
            .filter((i) => i.type === 1 && i.text_item?.text)
            .map((i) => i.text_item.text)
            .join("");
          received.push({ text, at: Date.now() }); // 先记账再挂住：重复发送会被数到两次
        } catch {
          received.push({ text: "<unparsable>", at: Date.now() });
        }
        return send({ ret: 0, message_id: ++seq }, wait);
      }
      if (failNextSends > 0) {
        failNextSends -= 1;
        // 用 HTTP 500 而不是 ret!=0：SDK 的发送层只看 HTTP 状态，ret 非 0 不会抛错。
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ret: -1, errmsg: "drill-induced failure" }));
        return;
      }
      try {
        const parsed = JSON.parse(body);
        const items = parsed.msg?.item_list ?? [];
        const text = items
          .filter((i) => i.type === 1 && i.text_item?.text)
          .map((i) => i.text_item.text)
          .join("");
        received.push({ text, at: Date.now() });
      } catch {
        received.push({ text: "<unparsable>", at: Date.now() });
      }
      return send({ ret: 0, message_id: ++seq });
    }
    if (req.url?.endsWith("/sendtyping")) return send({ ret: 0 });
    if (req.url?.endsWith("/getconfig")) return send({ ret: 0, typing_ticket: "tk" });
    if (req.url?.endsWith("/getupdates")) {
      if (queue.length > 0) {
        const msgs = queue;
        queue = [];
        return send({ ret: 0, msgs, get_updates_buf: `cursor-${++seq}` }, 20);
      }
      // 空响应也要慢一点：SDK 的轮询循环对空响应不 sleep，立刻返回会打成热循环。
      return send({ ret: 0, msgs: [], get_updates_buf: `cursor-${seq}` }, 400);
    }
    return send({ ret: 0 });
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

// 凭证与名单：名单 enabled=true 让桥按 ADR-0019 自动连接。
writeFileSync(
  join(home, ".wechatbot", "credentials.json"),
  JSON.stringify(
    { token: "fake-token", baseUrl, accountId: "fake-account", userId: BOT_USER, savedAt: new Date().toISOString() },
    null,
    2,
  ),
);
// `/status` 默认是关的（ADR-0009 只默认开 help/refresh），阶段 E 要用它读待补发条数。
writeFileSync(
  join(agentDir, "wechatbot.json"),
  `${JSON.stringify({ commands: { status: "on", resume: "on", history: "on" } }, null, 2)}\n`,
);

const rosterPath = join(agentDir, "wechat-roster.json");
const writeRoster = (sessionPath) =>
  writeFileSync(
    rosterPath,
    `${JSON.stringify(
      {
        version: 1,
        workspaces: {
          [ws]: {
            enabled: true,
            initialized: true,
            sessions: sessionPath
              ? [{ path: sessionPath, label: "drill", lastVisitedAt: Date.now(), messageCount: 1 }]
              : [],
            archived: [],
            pendingDestination: false,
          },
        },
      },
      null,
      2,
    )}\n`,
  );
writeRoster(undefined);

function inbound(text, clientId) {
  return {
    from_user_id: USER,
    to_user_id: BOT_USER,
    client_id: clientId,
    create_time_ms: Date.now(),
    message_type: 1, // USER
    message_state: 2, // FINISH
    context_token: "ctx-token",
    item_list: [{ type: 1, text_item: { text } }],
  };
}

// ── 跑一次真 pi（rpc 模式：会话常驻，桥才有机会处理入站）────────────────
function startPi({ continueSession }) {
  const args = ["--mode", "rpc", "-e", EXTENSION, "--model", MODEL];
  if (continueSession) args.push("--continue");
  const child = spawn("pi", args, {
    cwd: ws,
    env: {
      ...process.env,
      HOME: home,
      PI_CODING_AGENT_DIR: agentDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  // stdout 必须持续消费（否则 pi 因背压卡住），同时把 RPC 响应按 id 收起来。
  const responses = new Map();
  const statusUpdates = [];
  let buffer = "";
  child.stdout?.on("data", (chunk) => {
    buffer += String(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const record = JSON.parse(line);
        if (record?.type === "response" && record.id) responses.set(record.id, record);
        // setStatus 在 RPC 模式会作为 extension_ui_request 发出来：状态栏语义可以在这里断言。
        if (record?.type === "extension_ui_request" && record.method === "setStatus") {
          statusUpdates.push({ at: Date.now(), text: String(record.statusText ?? "") });
        }
      } catch {
        // 非 JSON 行（诊断输出）忽略
      }
    }
  });
  const rpc = async (id, command, timeoutMs = 30_000) => {
    child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (responses.has(id)) return responses.get(id);
      await sleep(50);
    }
    throw new Error(`RPC 超时：${command.type}`);
  };
  return { child, stderr: () => stderr, rpc, statusUpdates };
}

/** pi 的会话目录名由 cwd 编码而来，别自己拼：扫全部子目录取最新的那份。 */
function sessionFile() {
  const root = join(agentDir, "sessions");
  if (!existsSync(root)) return undefined;
  let best;
  for (const dir of readdirSync(root)) {
    for (const name of readdirSync(join(root, dir))) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, dir, name);
      const mtime = statSync(path).mtimeMs;
      if (!best || mtime > best.mtime) best = { path, mtime };
    }
  }
  return best?.path;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, { timeoutMs = 90_000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(200);
  }
  throw new Error(`等待超时：${label}`);
}

// 日志与几个小工具：阶段 B/C/D 都要用，放外面免得重复定义。
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const localDate = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
const logPath = join(home, ".pi", "logs", `wechat_${localDate}.log`);
/** 每次都重新读：日志是边跑边写的，缓存下来的快照会让断言变成竞态。 */
const logText = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
/**
 * journal 里「已准入」与「已结算」的条数是否相等。
 *
 * 进程被 kill 时会留下「已准入未结算」的记录，下一次启动 pi 会**回放**它（ADR-0011/0013）——
 * 回放本身是对的，但它会顺带把那条入站报文再处理一遍（带 context_token），
 * 于是「缓存里没有 token」这类场景会被悄悄破坏。杀进程前先等它平衡。
 */
const journalBalanced = () => {
  const lines = logText();
  const admitted = (lines.match(/journal admitted/g) ?? []).length;
  const settled = (lines.match(/journal settled/g) ?? []).length;
  return admitted === settled;
};
const squeeze = (t) => t.replace(/\s+/g, "").slice(0, 40);
const textOf = (r) =>
  (Array.isArray(r?.message?.content) ? r.message.content : [])
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("")
    .trim();

/** 已送达的 entryId（来自会话里的 wechat-refreshed 记录）。 */
function deliveredIds(rows) {
  const ids = new Set();
  for (const r of rows) {
    if (r.type === "custom" && r.customType === "wechat-refreshed") {
      for (const id of r.data?.ids ?? []) ids.add(id);
    }
  }
  return ids;
}

/** 挑最后一条「有正文且还没送过」的 assistant 条目：给已经 delivered 的 id 补标记是空操作。 */
function pickUndeliveredTarget(rows) {
  const delivered = deliveredIds(rows);
  return rows
    .filter((r) => r.type === "message" && r.message?.role === "assistant" && textOf(r))
    .filter((r) => !delivered.has(r.id))
    .at(-1);
}

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✅" : "❌"} ${label}${detail ? `  ${detail}` : ""}`);
};

let piRun;
try {
  // ── 阶段 0：扩展真的注册了那几个命令（UAT 手册第 0 步的 pi 侧判据）──
  console.log("阶段 0：扩展已加载且注册了 wechat / wechat-setting");
  piRun = startPi({ continueSession: false });
  await waitFor(() => connected, { label: "桥连上假平台（notifystart）" });
  const commandsReply = await piRun.rpc("c0", { type: "get_commands" });
  const registered = (commandsReply?.data?.commands ?? [])
    .map((c) => c.name)
    .filter((n) => n.startsWith("wechat"));
  check(
    ["wechat", "wechat-setting", "wechat-internal-session", "wechat-internal-reload"].every((n) =>
      registered.includes(n),
    ),
    "四个 wechat* 命令都在（UAT 第 0 步：扩展确实加载了）",
    registered.join(","),
  );

  // ── 阶段 A：入站 → 回复 ──────────────────────────────────────────────
  console.log("\n阶段 A：入站 → 模型 → 回复");
  queue.push(inbound("你好，随便回一句", "client-a1"));
  // 首用户配对会先回一条欢迎语（含 /help），模型正文是随后那一条。
  await waitFor(() => received.length >= 2, { label: "假平台收到欢迎语 + 模型回复" });
  check(
    received[0].text.includes("[bridge]") || received[0].text.includes("/help"),
    "第一条是首用户配对的欢迎语",
    JSON.stringify(received[0].text.slice(0, 30)),
  );
  check(received[1].text.trim().length > 0, "第二条是模型正文", JSON.stringify(received[1].text.slice(0, 40)));

  piRun.child.kill("SIGTERM");
  await sleep(1500);
  const session = sessionFile();
  check(Boolean(session), "会话文件已落盘", session ?? "(找不到)");

  // ── 阶段 B：补发 ─────────────────────────────────────────────────────
  console.log("\n阶段 B：把 A 的正文补记成未送达，再看它是否**先**补发");
  await waitFor(() => existsSync(session), { label: "会话文件可见" });
  const rows = readFileSync(session, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  // 必须挑「带正文」的那条：桥的 planCatchUp 只认有文本块的 assistant 条目，
  // 指向纯 toolCall 条目会被算成 missing（补发出 count:0 / missing:1）。
  const textAssistants = rows.filter(
    (r) => r.type === "message" && r.message?.role === "assistant" && textOf(r),
  );
  const lastAssistant = pickUndeliveredTarget(rows);
  check(
    Boolean(lastAssistant),
    "会话里有带正文的 assistant 条目（补发对象）",
    `候选 ${textAssistants.length} 条`,
  );
  // 追加条目必须带 `parentId` 指向当前最后一条：pi 的 getBranch() 是从 leaf 沿 parentId
  // 回溯的，不接上链的话这条标记会成为「孤立的 leaf」，分支里只剩它自己——正文查不到，
  // 补发就变成 `count:0 / missing:1`（演练当初就是这么抓到这一点的）。
  const lastRow = rows.at(-1);
  writeFileSync(
    session,
    `${readFileSync(session, "utf8")}${JSON.stringify({
      type: "custom",
      id: "injected-mark",
      parentId: lastRow?.id,
      timestamp: new Date().toISOString(),
      customType: "wechat-undelivered",
      data: { entryId: lastAssistant?.id, at: Date.now() },
    })}\n`,
  );
  writeRoster(session);

  connected = false;
  received.length = 0;
  piRun = startPi({ continueSession: true });
  await waitFor(() => connected, { label: "桥第二次连上" });
  queue.push(inbound("在吗", "client-b1"));
  // 顺序不预设（欢迎语相对补发可能在前也可能在后），只断言**补发早于对新消息的回复**。
  await waitFor(() => received.length >= 3, { label: "假平台收到 欢迎 + 补发 + 回复" });
  console.log(
    `  收到 ${received.length} 条：${received.map((r) => JSON.stringify(r.text.slice(0, 24))).join(" | ")}`,
  );

  const expected = textOf(lastAssistant);
  const catchUpIndex = received.findIndex((r) => squeeze(r.text) === squeeze(expected));
  const replyIndex = received.findIndex(
    (r) => !r.text.includes("[bridge]") && squeeze(r.text) !== squeeze(expected),
  );

  check(catchUpIndex >= 0, "平台收到了那条旧正文（补发）", JSON.stringify(expected.slice(0, 24)));
  check(replyIndex > catchUpIndex, "补发排在「对这条入站消息的回复」之前",
    `catchup@${catchUpIndex} / reply@${replyIndex}`);
  check(
    received.some((r) => r.text.includes("[bridge]") || r.text.includes("/help")),
    "连接欢迎语也在（说明这次是新进程连上来的）",
  );

  // ── 阶段 C：主动推送（ADR-0026 D1/D3）──────────────────────────────
  // 用 RPC 直接给 pi 一个 prompt：这个 run 不是微信入站派生的（event.source 不是 interactive），
  // 就是「委派结果回流」那一类。结算时桥该把它**主动推**到平台，不需要任何入站。
  console.log("\n阶段 C：无入站的 run → 主动推送");
  const before = received.length;
  piRun.child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "说一句话：委派结果三条都查到了" })}\n`);
  await waitFor(() => received.length > before, { label: "平台收到主动推送" });
  const pushed = received.at(-1).text;
  check(pushed.trim().length > 0, "推送正文非空", JSON.stringify(pushed.slice(0, 40)));

  const logRows = logText();
  check(
    logRows.includes("undelivered flushed"),
    "日志有 undelivered flushed（trigger=inbound）",
    (logRows.match(/undelivered flushed[^\n]*/) ?? [""])[0].slice(0, 90),
  );
  await waitFor(() => logText().includes("undelivered pushed"), {
    label: "日志出现 undelivered pushed（主动推送这条链路）",
  });
  check(
    logText().includes("undelivered recorded"),
    "日志有 undelivered recorded + pushed",
    (logText().match(/undelivered pushed[^\n]*/) ?? [""])[0].slice(0, 70),
  );
  check(!logText().includes("undelivered push failed"), "没有 push failed（这条推成功了）");

  // ── 阶段 D：`/refresh`（ADR-0026 D6）────────────────────────────────
  // 补发也可以由命令触发。为了让「入站先补发」不抢先，这一阶段单独起一次进程：
  // 桥看到的是 `/refresh` 命令（refreshesItself），补发交给命令处理器，trigger=refresh。
  console.log("\n阶段 D：/refresh 触发补发");
  piRun.child.kill("SIGTERM");
  await sleep(1500);

  const session2 = sessionFile();
  const rows2 = readFileSync(session2, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const target2 = pickUndeliveredTarget(rows2);
  const lastRow2 = rows2.at(-1);
  writeFileSync(
    session2,
    `${readFileSync(session2, "utf8")}${JSON.stringify({
      type: "custom",
      id: "injected-mark-2",
      parentId: lastRow2?.id,
      timestamp: new Date().toISOString(),
      customType: "wechat-undelivered",
      data: { entryId: target2?.id, at: Date.now() },
    })}\n`,
  );

  connected = false;
  received.length = 0;
  piRun = startPi({ continueSession: true });
  await waitFor(() => connected, { label: "桥第三次连上" });
  queue.push(inbound("/refresh", "client-d1"));
  await waitFor(
    () => received.some((r) => squeeze(r.text) === squeeze(textOf(target2))),
    { label: "平台收到 /refresh 的补发" },
  );
  check(true, "/refresh 把待补正文发到平台", JSON.stringify(textOf(target2).slice(0, 24)));

  // 再发一次：应回「没有未送达的回复。」（已送账单共用，不会重发）
  const beforeSecond = received.length;
  queue.push(inbound("/refresh", "client-d2"));
  await waitFor(() => received.length > beforeSecond, { label: "平台收到第二次 /refresh 的回复" });
  const secondAnswer = received.at(-1).text;
  check(
    secondAnswer.includes("没有未送达"),
    "第二次 /refresh 明确回答「没有未送达的回复。」",
    JSON.stringify(secondAnswer.slice(0, 30)),
  );

  const logRows2 = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  check(
    logRows2.includes('"trigger":"refresh"'),
    "日志里的补发 trigger 是 refresh（不是 inbound）",
    (logRows2.match(/undelivered flushed[^\n]*"trigger":"refresh"[^\n]*/) ?? [""])[0].slice(0, 80),
  );

  // ── 阶段 E：补发失败 → 标记保留 → `/status` 显示 1 pending → 下一个入站补上 ──
  // 这条对应 UAT 手册里「推送失败（不用等 token 过期）」那段的反向验证。
  console.log("\n阶段 E：补发失败 → 仍挂着 → 下一个入站补上");
  // 先造一条**新的** assistant 正文：阶段 C/D 那些都已经进过已送账单了，拿它们做补发对象是空操作。
  const beforeNew = received.length;
  queue.push(inbound("说一句话给我留个记录", "client-e0"));
  await waitFor(() => received.length > beforeNew, { label: "拿到一条新的模型正文" });
  piRun.child.kill("SIGTERM");
  await sleep(1500);

  const session3 = sessionFile();
  const rows3 = readFileSync(session3, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const target3 = pickUndeliveredTarget(rows3);
  check(Boolean(target3), "找到一条还没送过的正文（补发对象）");
  writeFileSync(
    session3,
    `${readFileSync(session3, "utf8")}${JSON.stringify({
      type: "custom",
      id: "injected-mark-3",
      parentId: rows3.at(-1)?.id,
      timestamp: new Date().toISOString(),
      customType: "wechat-undelivered",
      data: { entryId: target3?.id, at: Date.now() },
    })}\n`,
  );

  connected = false;
  received.length = 0;
  piRun = startPi({ continueSession: true });
  await waitFor(() => connected, { label: "桥第四次连上" });
  // 欢迎语是**收到第一条入站时**才发的（阶段 B 的顺序可以看出来：补发在前、欢迎语在后），
  // 所以连上就立刻武装失败：这次进程的第一条 sendmessage 就是补发那条。
  failNextSends = 1;

  queue.push(inbound("/status", "client-e1"));
  await waitFor(
    () => received.some((r) => r.text.includes("Undelivered: 1 pending")),
    { label: "/status 报告 1 条待补发" },
  );
  check(true, "补发失败后 /status 仍报 `Undelivered: 1 pending`");
  check(
    received.some((r) => r.text.includes("补发失败")),
    "用户收到了「补发失败，仍保留待下次补发」的说明",
  );

  const logE = readFileSync(logPath, "utf8");
  check(logE.includes("undelivered flush failed"), "日志有 undelivered flush failed");

  // 状态栏（ADR-0026 D5）：RPC 模式下 setStatus 会作为 extension_ui_request 发出来，
  // 所以「状态栏上真的出现过 +1 pending」可以在真机上证，而不只是在单测里 mock。
  const banners = piRun.statusUpdates.map((u) => u.text.replace(/\u001b\[[0-9;]*m/g, ""));
  check(
    banners.some((t) => t.includes("+1 pending")),
    "状态栏出现过 `+1 pending`（真 setStatus 记录，不是 mock）",
    banners.filter((t) => t.includes("pending")).at(-1) ?? banners.at(-1)?.slice(0, 40),
  );

  // `/refresh` 在补发失败时不能再补一句「没有未送达的回复。」——两句会自相矛盾。
  const beforeRefreshFail = received.length;
  failNextSends = 1;
  queue.push(inbound("/refresh", "client-e1b"));
  await waitFor(
    () => received.slice(beforeRefreshFail).some((r) => r.text.includes("补发失败")),
    { label: "失败的 /refresh 给出补发失败说明" },
  );
  const refreshFailReplies = received.slice(beforeRefreshFail).map((r) => r.text);
  check(
    !refreshFailReplies.some((t) => t.includes("没有未送达")),
    "补发失败时不再补一句「没有未送达的回复。」（不自相矛盾）",
    JSON.stringify(refreshFailReplies.map((t) => t.slice(0, 18))),
  );

  // 下一个入站：这次平台正常，补发应成功。
  const beforeFlush = received.length;
  queue.push(inbound("再试一次", "client-e2"));
  await waitFor(
    () => received.some((r) => squeeze(r.text) === squeeze(textOf(target3))),
    { label: "失败过一次的补发在下一个入站补上" },
  );
  check(true, "下一个入站把上次没补上的正文补上了", JSON.stringify(textOf(target3).slice(0, 24)));

  queue.push(inbound("/status", "client-e3"));
  await waitFor(
    () => received.slice(beforeFlush).some((r) => r.text.includes("Undelivered: none")),
    { label: "/status 回到 none" },
  );
  check(true, "补上之后 /status 回到 `Undelivered: none`");
  const bannersAfter = piRun.statusUpdates.map((u) => u.text.replace(/\u001b\[[0-9;]*m/g, ""));
  check(
    !bannersAfter.at(-1)?.includes("pending"),
    "补上之后状态栏不再带 pending",
    bannersAfter.at(-1)?.slice(0, 40),
  );

  // ── 阶段 F：`/help` 必须列出 `/refresh`（UAT 手册第 0 步的微信侧判据）──
  console.log("\n阶段 F：/help 能看到 /refresh");
  const beforeHelp = received.length;
  queue.push(inbound("/help", "client-f1"));
  // /help 可能超过单条上限被拆成多条（MAX_TEXT_LENGTH=4000），所以等「任意一条提到 /refresh」，
  // 不能只看最后一条——只看最后一条会偶发失败。
  await waitFor(
    () => received.slice(beforeHelp).some((r) => r.text.includes("/refresh")),
    { label: "/help 的回复里出现 /refresh" },
  );
  check(true, "/help 里列了 /refresh（取回结果的入口能被发现）");

  // ── 阶段 G：名单过期淘汰的用户可见面（票 01/04 的真机部分）──────────
  // 造一条 40 天没动过的会话文件并写进名单，重启后应被启动那次过期淘汰移出；
  // 微信侧 `/resume` 底部出现脚注、再发一次消失；`/history` 仍能检索到它。
  console.log("\n阶段 G：过期淘汰 → /resume 脚注 → /history 仍可找回");
  piRun.child.kill("SIGTERM");
  await sleep(1500);

  const session4 = sessionFile();
  const sessionDir = dirname(session4);
  const oldPath = join(sessionDir, "2026-01-01T00-00-00-000Z_drillold.jsonl");
  const header = JSON.parse(readFileSync(session4, "utf8").split("\n")[0]);
  const oldRows = [
    JSON.stringify({ ...header, id: "drill-old" }),
    JSON.stringify({
      type: "message",
      id: "old-1",
      parentId: "drill-old",
      timestamp: new Date(Date.now() - 40 * 86400_000).toISOString(),
      message: { role: "user", content: [{ type: "text", text: "很久以前聊过的发布流程与回滚步骤" }] },
    }),
  ];
  writeFileSync(oldPath, `${oldRows.join("\n")}\n`);
  const oldTime = (Date.now() - 40 * 86400_000) / 1000;
  utimesSync(oldPath, oldTime, oldTime);
  writeRoster(session4); // 先按当前会话写一遍
  const rosterNow = JSON.parse(readFileSync(rosterPath, "utf8"));
  rosterNow.workspaces[ws].sessions.push({
    path: oldPath,
    label: "旧会话-发布流程",
    lastVisitedAt: Date.now() - 40 * 86400_000,
    messageCount: 1,
  });
  writeFileSync(rosterPath, `${JSON.stringify(rosterNow, null, 2)}\n`);

  connected = false;
  received.length = 0;
  piRun = startPi({ continueSession: true });
  await waitFor(() => connected, { label: "桥第五次连上" });
  await waitFor(
    () => readFileSync(logPath, "utf8").includes("roster expired"),
    { label: "启动那次过期淘汰移出了旧会话" },
  );
  check(true, "启动那次过期淘汰把 40 天未动的会话移出名单", (readFileSync(logPath, "utf8").match(/roster expired[^\n]*/) ?? [""])[0].slice(0, 90));

  const beforeResume = received.length;
  queue.push(inbound("/resume", "client-g1"));
  await waitFor(
    () => received.slice(beforeResume).some((r) => r.text.includes("已清理")),
    { label: "/resume 底部出现清理脚注" },
  );
  const resumeReply = received.slice(beforeResume).at(-1).text;
  check(resumeReply.includes("可用 /history 找回"), "脚注写明了可找回（语气与实际一致）");

  const beforeSecondResume = received.length;
  queue.push(inbound("/resume", "client-g2"));
  await waitFor(() => received.length > beforeSecondResume, { label: "第二次 /resume 的回复" });
  check(
    !received.at(-1).text.includes("已清理"),
    "脚注只出现一次：第二次 /resume 不再有",
    JSON.stringify(received.at(-1).text.slice(0, 40)),
  );

  // ── 阶段 H：推送在飞时来了入站，正文不能被补发重发一遍 ──────────────
  // 竞态成立需要三个条件同时满足：①已经有一条待补发（否则入站根本不会触发补发）；
  // ②新 run 的标记已落盘；③它的推送还挂在网络上。三步缺一不可——我前两版漏了①，演练因此一直是绿的。
  console.log("\n阶段 H：推送在飞 + 同时来入站 → 正文只送一次");

  // ① 先造一条待补发：让下一次推送失败。
  const logOffsetH = logText().length;
  failNextSends = 1;
  void piRun.rpc("h0", { type: "prompt", message: "说一句话：阶段H的第一条委派结果", streamingBehavior: "followUp" });
  await waitFor(
    () => logText().slice(logOffsetH).includes("undelivered push failed"),
    { label: "第一条推送失败（形成待补发）" },
  );

  // ②③ 再让下一条推送挂在网络上，并在标记落盘之后插一条入站。
  const beforeH = received.length;
  const logOffsetH2 = logText().length;
  holdNextSendMs = 5000;
  void piRun.rpc("h1", { type: "prompt", message: "说一句话：阶段H的第二条委派结果", streamingBehavior: "followUp" });
  await waitFor(
    () => logText().slice(logOffsetH2).includes("undelivered recorded"),
    { label: "第二条的标记已落盘（推送仍在飞）" },
  );
  queue.push(inbound("在吗（阶段H）", "client-h1"));
  await waitFor(() => received.slice(beforeH).length >= 2, { label: "阶段 H 收到补发与回复" });
  await sleep(1500); // 留出竞态窗口

  // 用会话里的最近两条正文核对「每条只送一次」。
  const rowsH = readFileSync(sessionFile(), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const textsH = rowsH
    .filter((r) => r.type === "message" && r.message?.role === "assistant" && textOf(r))
    .map((r) => squeeze(textOf(r)))
    .slice(-2);
  const counts = textsH.map((t) => received.slice(beforeH).filter((r) => squeeze(r.text) === t).length);
  // 先钉住前提：`every` 对空数组恒真，取不到两条正文时下面那条断言会空转变绿——
  // 而这个阶段是 ADR-0026 「重复投递竞态」的唯一台架证据，静默变绿等于没测。
  check(
    textsH.length === 2,
    "从会话里取到两条待核对的正文",
    `实际 ${textsH.length} 条：${JSON.stringify(textsH.map((t) => t.slice(0, 20)))}`,
  );
  check(
    counts.every((n) => n <= 1),
    "推送在飞的那条没有被补发再送一遍",
    `最近两条正文在本阶段出现次数：${JSON.stringify(counts)}`,
  );

  // 杀进程前等 journal 平衡：否则下一次启动会回放未结算的 turn（见 journalBalanced 的注释）。
  await waitFor(() => journalBalanced(), { label: "journal 已平衡（没有未结算的 turn）" });

  // ── 阶段 I：UAT 手册第 2 步的「反向验证」——缓存里没有 context_token ──────
  // 手册让人把 ~/.wechatbot/context_tokens.json 改名再 /reload。这里等价地：删掉临时 HOME 里的
  // 那份、重启桥（缓存只在启动时读一次），然后让一次 run 结算去推——应抛 NoContextError。
  console.log("\n阶段 I：缓存无 context_token → 推送失败 → 入站自带 token 补上");
  piRun.child.kill("SIGTERM");
  await sleep(3000); // 上一个进程要彻底退出，否则桥锁还在、新进程连不上
  rmSync(join(home, ".wechatbot", "context_tokens.json"), { force: true });

  connected = false;
  received.length = 0;
  const logOffsetI = logText().length;
  piRun = startPi({ continueSession: true });
  await waitFor(() => connected, { label: "桥第六次连上" });
  const promptI = await piRun.rpc("i1", { type: "prompt", message: "说一句话：阶段I的委派结果", streamingBehavior: "followUp" });
  console.log(`  prompt 结果：${JSON.stringify(promptI?.data ?? promptI?.error ?? null)}`);
  await waitFor(
    () => logText().slice(logOffsetI).includes("undelivered push failed"),
    { label: "推送因缺少 context_token 失败" },
  );
  const pushFailLine = (logText().slice(logOffsetI).match(/undelivered push failed[^\n]*/) ?? [""])[0];
  check(
    pushFailLine.includes("NoContextError") || pushFailLine.includes("No context_token"),
    "失败原因就是 NoContextError（与手册描述一致）",
    pushFailLine.slice(0, 100),
  );

  // 入站报文自带 token：补发应该立刻成功。
  queue.push(inbound("在吗（阶段I）", "client-i1"));
  await waitFor(
    () => received.some((r) => r.text.includes("阶段I的委派结果")),
    { label: "入站后把阶段 I 的正文补上" },
  );
  check(true, "入站报文自带 token，补发随即成功");

  const beforeHistory = received.length;
  queue.push(inbound("/history 发布流程", "client-g3"));
  await waitFor(() => received.length > beforeHistory, { label: "/history 的回复" });
  const historyReply = received.at(-1).text;
  check(
    historyReply.includes("历史会话检索") && historyReply.includes("发布流程"),
    "被淘汰的会话仍能由 /history 检索到（只移出名单、没删会话）",
    JSON.stringify(historyReply.slice(0, 60)),
  );
} catch (error) {
  failures += 1;
  console.log(`  ❌ 演练中断：${error.message}`);
  if (piRun?.stderr()) console.log(`  pi stderr: ${piRun.stderr().slice(-400)}`);
  console.log(`  平台这一轮收到的 ${received.length} 条：`);
  for (const r of received) console.log(`    - ${JSON.stringify(r.text.slice(0, 60))}`);
  // 失败时把桥日志尾部打出来：没有这段，超时只剩「没等到」，看不出桥到底做了什么。
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const localDate = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const logFile = join(home, ".pi", "logs", `wechat_${localDate}.log`);
  if (existsSync(logFile)) {
    console.log("  —— 桥日志尾部 ——");
    console.log(
      readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(-30)
        .map((l) => `  ${l.slice(0, 160)}`)
        .join("\n"),
    );
  }
} finally {
  piRun?.child.kill("SIGTERM");
  server.close();
  // 子进程可能还在写会话文件：删目录要带重试，否则偶发 ENOTEMPTY 会把演练结果盖掉。
  // 清理失败本身不该让演练「看起来失败」——但也必须说出来（磁盘满时会留下临时目录）。
  await sleep(500);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.log(`  ⚠ 临时目录没删干净（${root}）：${error.message}`);
  }
}

console.log(failures === 0 ? "\n全部符合预期" : `\n${failures} 项不符`);
process.exit(failures === 0 ? 0 : 1);
