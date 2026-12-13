import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 架构不变量（ticket 01，参考 pi-telegram 的 tests/invariants.test.ts 里最有价值的一条）：
 * 项目内相对 import 不得成环。
 *
 * 为什么先立这条：本轮会在 src/ 下新增多个模块（bridge-lock / message-groups / origin /
 * process-identity / seen-store / time-injection），无环是「深模块 + 单一方向依赖」的
 * 最低成本护栏——环只会在模块变多时出现，而出现后很难在 review 里看出来。
 */

/**
 * 包根按测试文件自身定位，不用 `process.cwd()`：从仓库根（`npx vitest --root pi-agent`）
 * 或 IDE 里跑时 cwd 不是 pi-agent，旧写法会 ENOENT 失败，把「架构不变量被破坏」
 * 和「你站错目录了」混成同一个红。
 */
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(PKG_ROOT, "src");

function sourceFiles(): string[] {
  return readdirSync(SRC)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => normalize(join("src", name)))
    .sort();
}

/** 抽出所有相对 import/export-from 的说明符（含副作用 import 与动态 import）。 */
export function relativeSpecifiers(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /from\s+["'](\.[^"']+)["']/g,
    /import\s+["'](\.[^"']+)["']/g,
    /import\s*\(\s*["'](\.[^"']+)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
    }
  }
  return [...found];
}

/** `./x.js` → `src/x.ts`（NodeNext 的 ESM 写法）；解析不到返回 null。 */
function resolveRelative(fromFile: string, specifier: string): string | null {
  const base = normalize(join(fromFile, "..", specifier));
  const candidates = [
    base.replace(/\.js$/u, ".ts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  for (const candidate of candidates) {
    const normalized = normalize(candidate);
    if (existsSync(join(PKG_ROOT, normalized))) return normalized;
  }
  return null;
}

function buildGraph(files: string[]): {
  graph: Map<string, string[]>;
  unresolved: string[];
} {
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const file of files) {
    const deps: string[] = [];
    const source = readFileSync(join(PKG_ROOT, file), "utf-8");
    for (const specifier of relativeSpecifiers(source)) {
      const resolved = resolveRelative(file, specifier);
      if (!resolved) {
        unresolved.push(`${file} → ${specifier}`);
        continue;
      }
      if (known.has(resolved)) deps.push(resolved);
    }
    graph.set(file, deps.sort());
  }
  return { graph, unresolved };
}

function findCycles(graph: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (file: string): void => {
    const at = stack.indexOf(file);
    if (at !== -1) {
      cycles.push([...stack.slice(at), file]);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    stack.push(file);
    for (const dep of graph.get(file) ?? []) visit(dep);
    stack.pop();
  };
  for (const file of graph.keys()) visit(file);
  return cycles;
}

describe("架构不变量：src 内相对 import 无环", () => {
  it("扫描到的源文件包含本轮新增的模块", () => {
    const files = sourceFiles();
    for (const expected of [
      "src/bridge-lock.ts",
      "src/message-groups.ts",
      "src/origin.ts",
      "src/process-identity.ts",
      "src/seen-store.ts",
      "src/time-injection.ts",
      "src/roster.ts",
      "src/roster-store.ts",
      "src/session-menu.ts",
      "src/wechat-options.ts",
    ]) {
      expect(files).toContain(normalize(expected));
    }
  });

  it("每个相对 import 都能解析到真实文件（防拼错扩展名）", () => {
    const { unresolved } = buildGraph(sourceFiles());
    expect(unresolved).toEqual([]);
  });

  it("import 图没有环", () => {
    const { graph } = buildGraph(sourceFiles());
    const cycles = findCycles(graph);
    expect(cycles, cycles.map((c) => c.join(" -> ")).join("\n")).toEqual([]);
  });

  it("纯逻辑模块不依赖带 IO 的模块（依赖方向单向）", () => {
    // 新增模块时**必须**按「纯逻辑 / 带 IO」归入对应清单，否则这条不变量对它不生效。
    const pure = [
      "src/origin.ts",
      "src/time-injection.ts",
      "src/message-groups.ts",
      "src/bridge-state.ts",
      "src/roster.ts",
      "src/undelivered.ts",
      "src/session-menu.ts",
      "src/wechat-options.ts",
    ];
    const io = [
      "src/journal.ts",
      "src/seen-store.ts",
      "src/bridge-lock.ts",
      "src/process-identity.ts",
      "src/config-store.ts",
      "src/roster-store.ts",
    ];
    for (const file of pure) {
      const source = readFileSync(join(PKG_ROOT, file), "utf-8");
      for (const target of io) {
        expect(
          source.includes(`./${target.replace(/^src\//u, "").replace(/\.ts$/u, ".js")}`),
          `${file} 不应 import ${target}`,
        ).toBe(false);
      }
    }
  });

  it("本轮新增的模块不直接 import pi 的 SDK", () => {
    // 既存例外：index.ts（扩展入口）、config-store.ts / panel.ts（历史遗留）。
    // 「SDK import 集中到单一 adapter」是重构议题，不在本轮范围（见 ticket 讨论）。
    const allowed = new Set(
      ["src/index.ts", "src/config-store.ts", "src/panel.ts"].map((f) => normalize(f)),
    );
    const offenders = sourceFiles()
      .filter((file) => !allowed.has(file))
      .filter((file) =>
        readFileSync(join(PKG_ROOT, file), "utf-8").includes(
          "@earendil-works/pi-coding-agent",
        ),
      );
    expect(offenders).toEqual([]);
  });
});

describe("relativeSpecifiers 解析器", () => {
  it("识别 from / 副作用 import / 动态 import 三种写法", () => {
    const source = [
      'import { a } from "./a.js";',
      'import "./side-effect.js";',
      'const b = await import("./b.js");',
      'import type { C } from "../c.js";',
      'import { z } from "zod";',
    ].join("\n");
    expect(relativeSpecifiers(source).sort()).toEqual([
      "../c.js",
      "./a.js",
      "./b.js",
      "./side-effect.js",
    ]);
  });
});

describe("relative 辅助函数自检", () => {
  it("relative 能表达 src 下的兄弟关系", () => {
    expect(relative(PKG_ROOT, join(SRC, "origin.ts"))).toBe(
      join("src", "origin.ts"),
    );
  });
});
