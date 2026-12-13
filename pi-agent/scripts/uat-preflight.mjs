#!/usr/bin/env node
/**
 * 跑 UAT 之前的 30 秒自检：**我现在这头跑的是新代码吗？**
 *
 * 这是真机上最容易翻车的一步，而且翻车时的表现极具误导性——桥照常工作，
 * 只是新功能「一条都不生效」。本次开发就实测踩到：桥工作区装的是 `git:` 版本的
 * 上游旧代码，本地工作区的改动根本没被加载。
 *
 * 判据来自 `pi list`（pi 自己报的「装了什么、落在哪个目录」），再检查那个目录里
 * 有没有本特性依赖的文件与符号，以及 `nodejs/dist` 是否已经构建：
 *
 *   1) `pi-agent/src/roster.ts` 含 `expireSessions`      → 名单过期淘汰在这份代码里
 *   2) `pi-agent/src/undelivered.ts` 含 `CATCHUP_LIMIT`  → 未送达回复补发在这份代码里
 *   3) `nodejs/dist/index.js` 存在                       → 桥要用的 SDK 构建产物在
 *
 * 用法：在**跑桥的那个工作区**里执行 `node <仓库>/pi-agent/scripts/uat-preflight.mjs`
 *      （或 `npm run uat:preflight`，在 pi-agent/ 下）。
 * 退出码：0 = 至少装了一份带新代码的 wechatbot 且产物齐；1 = 装了但没有新代码（会白跑）；
 *        2 = 这个工作区根本没装 wechatbot。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = process.cwd();
const has = (file, needle) => {
  try {
    return readFileSync(file, "utf8").includes(needle);
  } catch {
    return false;
  }
};

/**
 * `pi list` 读不出来（`pi` 不在 PATH、非零退出）不是「装了但不是这份代码」，
 * 而是「无法回答这个问题」：跟「没装」一样按边界事实处理，退出码 2，并把真实原因打出来
 * ——否则本脚本会以一个未捕获异常（栈 + exit 1）结束，而 1 在文档里意味着「装的是旧代码」。
 */
function installedPackages() {
  try {
    // stderr 一并吞掉：不在 git 仓库里的目录，pi 自己会打一行 `fatal: not a git repository`，
    // 那行与本脚本要回答的问题无关，留着只会让自检输出看着像出错了。
    const out = execFileSync("pi", ["list"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const packages = [];
    let current = null;
    for (const line of out.split("\n")) {
      if (/^\s{2}\S/.test(line) && !/^\s{4}\S/.test(line)) {
        current = { spec: line.trim(), path: undefined };
        packages.push(current);
      } else if (/^\s{4}\S/.test(line) && current) {
        current.path = line.trim();
      }
    }
    return packages;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`读不出 \`pi list\`：${detail}`);
    console.log("先确认 `pi` 在 PATH 里（`pi --version`），再重跑这条自检。");
    process.exit(2);
  }
}

const wechat = installedPackages().filter(
  (p) => p.spec.includes("wechatbot") || (p.path ?? "").includes("wechatbot"),
);

if (wechat.length === 0) {
  console.log(`工作区 ${cwd} 没有装 wechatbot。`);
  console.log("先装：pi install <仓库>/pi-agent -l --approve");
  process.exit(2);
}

let ok = 0;
/**
 * 装法有两种，落地路径的形状不同：
 *   仓库根（`pi install <仓库>` 做 git 安装，或本地目录装整个仓库）→ `<root>/pi-agent/src/...`
 *   子包     （`pi install <仓库>/pi-agent -l`，README 的推荐做法）  → `<root>/src/...`
 */
function layout(root) {
  if (existsSync(join(root, "src/roster.ts"))) return { agent: root, repo: resolve(root, "..") };
  return { agent: join(root, "pi-agent"), repo: root };
}

for (const pkg of wechat) {
  const root = pkg.path ?? "";
  const { agent, repo } = layout(root);
  const rosterOk = has(join(agent, "src/roster.ts"), "expireSessions");
  const undeliveredOk = has(join(agent, "src/undelivered.ts"), "CATCHUP_LIMIT");
  const distOk = existsSync(join(repo, "nodejs/dist/index.js"));
  const fresh = rosterOk && undeliveredOk && distOk;
  if (fresh) ok += 1;
  console.log(`${fresh ? "✅" : "❌"} ${pkg.spec}`);
  console.log(`   路径 ${root || "(pi list 未报路径)"}`);
  console.log(
    `   名单淘汰 ${rosterOk ? "有" : "缺"} · 未送达补发 ${undeliveredOk ? "有" : "缺"} · nodejs/dist ${distOk ? "在" : "缺"}`,
  );
  if (pkg.spec.startsWith("git:")) {
    console.log("   ⚠ git 安装：内容是**远端**的，本地未提交的改动不会生效（这就是最容易白跑的情形）");
  }
}

// 仓库自己的构建产物是否比源码旧（本地安装会把工作区的文件直接加载）。
const here = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
try {
  const srcNewest = Math.max(
    ...execFileSync("find", [join(here, "nodejs", "src"), "-name", "*.ts"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((f) => statSync(f).mtimeMs),
  );
  const dist = statSync(join(here, "nodejs/dist/index.js")).mtimeMs;
  if (dist < srcNewest) {
    console.log("⚠ nodejs/dist 比 nodejs/src 旧：先 cd nodejs && npm run build");
  }
} catch {
  /* 仓库路径不在预期位置（例如从 git 安装的副本）：跳过这条，只看落地包的检查结果 */
}

if (ok === 0) {
  console.log("\n装了，但不是这份代码 —— 现在跑 UAT 会看不到任何新行为。");
  process.exit(1);
}
console.log("\n可以开始 UAT。要盯的日志：~/.pi/logs/wechat_<日期>.log（见 README 的「名单过期淘汰」与「未送达回复与补发」两节）。");
