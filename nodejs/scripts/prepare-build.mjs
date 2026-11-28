/**
 * npm `prepare` 钩子：安装本包时自动构建 dist。
 *
 * 两种入口：
 *  - 本地开发：`cd nodejs && npm ci`，devDependencies 装了 → 直接构建；
 *  - git 安装：pi 对 git 源跑的是 `npm install --omit=dev`（package-manager.js
 *    `getGitDependencyInstallArgs`），没有 tsc。此时 `dist/` 已入库并随 clone 下来，
 *    保留产物即可，不报错——否则 `pi install git:...` 会当场失败。
 * 两者都没有时（产物缺失且无工具链）才报错：这才是真正装不上的情况，
 * 而且必须当场失败——否者下游只会看到 `ERR_MODULE_NOT_FOUND` / `TS2307`（见 docs/adr/0001）。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hasDist = existsSync(join(root, "dist", "index.js"));

if (!existsSync(join(root, "node_modules", "typescript"))) {
	if (hasDist) {
		console.warn(
			"[wechatbot] no build toolchain here (npm install --omit=dev); keeping the committed dist/",
		);
		process.exit(0);
	}
	console.error("[wechatbot] cannot build dist: this package's devDependencies are missing.");
	console.error("[wechatbot] install them first, then retry:");
	console.error(`[wechatbot]   cd ${root} && npm ci`);
	process.exit(1);
}

const result = spawnSync("npm", ["run", "build"], {
	cwd: root,
	stdio: "inherit",
	shell: process.platform === "win32",
});

process.exit(result.status ?? 1);