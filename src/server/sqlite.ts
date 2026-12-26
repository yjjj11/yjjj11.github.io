import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { root } from 'astro:config/server';

// 所有落盘的 SQLite 库共用这一个开库入口（现在有 quiz.db 和 site.db 两个）。
//
// 抽出来的理由不是「少写几行」，是**懒加载 + 动态 import 这条纪律只能有一份**：
// node:sqlite 是实验性内置模块，在它不可用的 Node 上顶层 import 会让整个进程起不来。
// 而这些模块会被路由**静态引用**，所以静态 import 的代价是整站 500，不是「某个功能坏了」。
// 这条如果散成两份，早晚有一份会被写成顶层 import。

export type Db = import('node:sqlite').DatabaseSync;
type SqliteModule = typeof import('node:sqlite');

const OPEN_ERROR =
	`当前 Node（${process.version}）没有可用的内置 node:sqlite。` +
	'需要升到自带它的版本（本机 22.22.1 实测可用）。';

/**
 * 库文件落在 `<项目根>/data/`。
 *
 * 为什么是这个位置：线上重发布的配方是 `git pull && npm ci && npm run build`。
 * `npm ci` 会**删掉重建 node_modules/**，`astro build` 会**覆盖 dist/**。
 * data/ 是仓库里唯一一个「git 不管、不在 node_modules、也不在 dist」的位置，
 * 所以它是唯一能活过重发布的地方。已经在 .gitignore 里。
 *
 * 注意 root 来自 astro:config/server，它是**构建那一刻的绝对路径**、被序列化进产物，
 * 不是运行时的 cwd。线上是在 /srv/blog 里构建的，所以它指向 /srv/blog/data。
 *
 * DATA_DIR 环境变量可以整个换掉这个目录——**只为测试存在**（测试要一个一次性的库，
 * 绝不能碰线上那份）。它是运行时读的，不是构建期的值。
 */
function resolveDataDir(): string {
	const override = process.env.DATA_DIR;
	if (override) return path.resolve(override);
	return path.join(fileURLToPath(root), 'data');
}

// 一个库文件一个 promise。同一个库被并发打开时共用同一次 open。
const handles = new Map<string, Promise<Db>>();

/**
 * 打开（必要时创建）`data/<name>`，并把 schema 建好。
 *
 * 失败**不缓存**：open() 的 promise 会从表里删掉，下次调用重新试一遍。
 * 缓存失败的话，一次赶巧的瞬时错误（比如磁盘满了一下）会让这个库在本进程内永久不可用。
 */
export function openDataDb(name: string, schema: string): Promise<Db> {
	let opening = handles.get(name);
	if (!opening) {
		opening = open(name, schema).catch((err) => {
			handles.delete(name);
			throw err;
		});
		handles.set(name, opening);
	}
	return opening;
}

async function open(name: string, schema: string): Promise<Db> {
	let mod: SqliteModule;
	try {
		mod = await import('node:sqlite');
	} catch {
		throw new Error(OPEN_ERROR);
	}

	const dir = resolveDataDir();
	await mkdir(dir, { recursive: true });

	const handle = new mod.DatabaseSync(path.join(dir, name));
	// WAL：读写不互相堵。单进程同步 API 下不是必需，但将来多一个进程读也不会出事。
	handle.exec('PRAGMA journal_mode = WAL');
	handle.exec('PRAGMA busy_timeout = 3000');
	handle.exec(schema);

	// 启动时那一行 `ExperimentalWarning: SQLite is an experimental feature` 是预期内的，
	// **刻意不抑制**：它说的是这个内置模块的 API 还可能变，属于该知道的信息。
	// 哪天真变了，代码会在这里直接报错，而不是悄悄用错。

	return handle;
}
