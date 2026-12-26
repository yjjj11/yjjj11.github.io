import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { dataDir } from './agent-paths';

// Agent 自己用的两个 SQLite 库（rag.db / agent.db）的开库入口。
// 和 sqlite.ts 是同一套纪律：node:sqlite 懒加载 + 动态 import，绝不放模块顶层，
// 否则在 Node 不带内置 sqlite 时整个聊天模块都会加载失败（不只是 RAG 坏了）。

export type Db = import('node:sqlite').DatabaseSync;

const handles = new Map<string, Promise<Db>>();

export function openAgentDb(name: string, schema: string): Promise<Db> {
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
	const mod = await import('node:sqlite');
	const dir = dataDir();
	await mkdir(dir, { recursive: true });
	const handle = new mod.DatabaseSync(path.join(dir, name));
	handle.exec('PRAGMA journal_mode = WAL');
	handle.exec('PRAGMA busy_timeout = 3000');
	handle.exec(schema);
	return handle;
}
