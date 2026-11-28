import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const AGENT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_DIR = join(AGENT_DIR, "..");

function manifest(path: string): any {
  return JSON.parse(readFileSync(path, "utf-8"));
}

const agent = manifest(join(AGENT_DIR, "package.json"));
const root = manifest(join(REPO_DIR, "package.json"));

/** `file:../nodejs` 与 `file:./nodejs` 指向同一个包：归一成目录名再比。 */
function normalizeSpec(spec: string): string {
  if (!spec.startsWith("file:")) return spec;
  const parts = spec.split("/").filter(Boolean);
  return `file:<${parts[parts.length - 1]}>`;
}

const HOST_PROVIDED = ["@earendil-works/pi-coding-agent", "typebox"];

// `pi install git:...` 只读**仓库根**的 package.json，并在 clone 出来的目录里跑
// `npm install --omit=dev --legacy-peer-deps`（pi 的 package-manager.js：`installGit` +
// `getGitDependencyInstallArgs`）。两个后果必须由测试咬住：
//  1. 根清单漏一个运行时依赖 → 装出来的桥在 import 时崩，而本地开发完全看不出；
//  2. 根清单里写 devDependencies → --omit=dev 下根本不会装，等于骗人。
describe("git 安装入口（仓库根 package.json）", () => {
  it("pi 清单指向真实存在的扩展入口", () => {
    expect(root.pi?.extensions).toEqual(["./pi-agent/src/index.ts"]);
    expect(existsSync(join(REPO_DIR, "pi-agent", "src", "index.ts"))).toBe(true);
  });

  it("运行时依赖与 pi-agent 的清单一致（漏一个 = git 装出来的桥起不来）", () => {
    const names = Object.keys(agent.dependencies).sort();
    expect(Object.keys(root.dependencies ?? {}).sort()).toEqual(names);
    for (const name of names) {
      expect(normalizeSpec(root.dependencies[name]), name).toBe(
        normalizeSpec(agent.dependencies[name]),
      );
    }
  });

  it("host 提供的包只放在 peerDependencies（pi 的硬规则）", () => {
    expect(root.peerDependencies).toEqual(agent.peerDependencies);
    for (const host of HOST_PROVIDED) {
      expect(root.dependencies?.[host]).toBeUndefined();
      expect(root.peerDependencies?.[host], host).toBe("*");
    }
  });

  it("根清单不声明 devDependencies（git 安装是 --omit=dev，声明了也不会装）", () => {
    expect(root.devDependencies).toBeUndefined();
  });
});