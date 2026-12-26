import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Agent / RAG 这一块自己解析项目根和 data/ 目录。
//
// 为什么不复用 sqlite.ts：那个模块顶层 `import { root } from 'astro:config/server'`，
// 只有 Astro 的 Vite 构建/运行期认识这个虚拟模块；单独跑脚本或未来拆出去复用会直接炸。
// 这里改成从 cwd 往上（以及从当前文件往上）找 package.json，源码和 dist 里都能用。
// 仍然尊重 DATA_DIR——测试和部署都可以把落盘位置整个换掉。

function findUp(start: string): string | null {
	let dir = start;
	for (let i = 0; i < 8; i++) {
		if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

let cachedRoot: string | null = null;

export function projectRoot(): string {
	if (cachedRoot) return cachedRoot;
	const fromEnv = process.env.APP_ROOT;
	if (fromEnv && fs.existsSync(path.join(fromEnv, 'package.json'))) {
		cachedRoot = path.resolve(fromEnv);
		return cachedRoot;
	}
	const fromCwd = findUp(process.cwd());
	if (fromCwd) {
		cachedRoot = fromCwd;
		return cachedRoot;
	}
	const here = path.dirname(fileURLToPath(import.meta.url));
	const fromFile = findUp(here);
	cachedRoot = fromFile || process.cwd();
	return cachedRoot;
}

/** `<项目根>/data/`，可用 DATA_DIR 覆盖（和 sqlite.ts 同一语义）。 */
export function dataDir(): string {
	if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
	return path.join(projectRoot(), 'data');
}

export function contentDir(): string {
	return path.join(projectRoot(), 'src', 'content');
}
