// 管理员账号的 CLI。**这是唯一能开出第一个管理员账号的地方**——
// 网页上的登录表单只能验已有的账号，不能建。
//
//   node scripts/admin.mjs set yjj 0000     # 建账号或改口令
//   node scripts/admin.mjs list             # 看有哪些账号
//   node scripts/admin.mjs del yjj          # 删账号（连带踢掉它的所有会话）
//
// 口令也可以从环境变量来（ADMIN_PASSWORD=xxx node scripts/admin.mjs set yjj），
// 那样不会留在 shell 历史里。
//
// 库是 data/site.db，和题库的 quiz.db 同一个目录。**它不在 git 里**——
// data/ 整个被 gitignore 了。所以「服务器重建了」等于「账号没了」，
// 那时重新跑一次 set 就行。这一点写在 DEPLOY.md 里。
//
// ⚠️ 这个文件里的 SCHEMA 和哈希逻辑是 src/server/auth.ts 的副本。
// 抄一份的原因：那个模块 import 了 astro:config/server（一个只存在于
// Astro 构建过程中的虚拟模块），普通 node 进程加载不了它。
// 防漂移靠 scripts/test-auth.mjs：它会真的跑这个 CLI 建账号，再让服务端登录一次——
// 两边 schema 一旦对不上，那条用例就会红。

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..');

const DB_NAME = 'site.db';
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
	name       TEXT PRIMARY KEY,
	pw_hash    TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	user       TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
`;

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

const scryptAsync = promisify(scrypt);

async function hashPassword(password) {
	const salt = randomBytes(16);
	const derived = await scryptAsync(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
	return ['scrypt', N, R, P, salt.toString('base64'), derived.toString('base64')].join('$');
}

// 和 src/server/sqlite.ts 的 resolveDataDir 一致：DATA_DIR 可以整个换掉目录（测试用）
function resolveDataDir() {
	return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
}

async function openDb() {
	let mod;
	try {
		mod = await import('node:sqlite');
	} catch {
		die(`当前 Node（${process.version}）没有内置的 node:sqlite，升到 22.5+ 再试。`);
	}
	const dir = resolveDataDir();
	await mkdir(dir, { recursive: true });
	const db = new mod.DatabaseSync(path.join(dir, DB_NAME));
	db.exec('PRAGMA busy_timeout = 3000');
	db.exec(SCHEMA);
	return db;
}

function die(msg) {
	console.error('✗ ' + msg);
	process.exit(1);
}

const now = () => new Date().toISOString();

async function cmdSet(db, args) {
	const name = (args[0] || '').trim();
	if (!name) die('用法：node scripts/admin.mjs set <账号> [密码]');
	if (name.length > 64) die('账号太长了（上限 64 字）');

	const password = args[1] ?? process.env.ADMIN_PASSWORD ?? '';
	if (!password) {
		die(
			'没给密码。两种给法：\n' +
				'  node scripts/admin.mjs set ' +
				name +
				' 你的密码\n' +
				'  ADMIN_PASSWORD=你的密码 node scripts/admin.mjs set ' +
				name +
				'   ← 推荐，不会留在 shell 历史里',
		);
	}
	if (password.length > 256) die('密码太长了（上限 256 字）');

	const existed = !!db.prepare('SELECT 1 FROM users WHERE name = ?').get(name);
	const t = now();
	db.prepare(
		`INSERT INTO users (name, pw_hash, created_at, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(name) DO UPDATE SET pw_hash = excluded.pw_hash, updated_at = excluded.updated_at`,
	).run(name, await hashPassword(password), t, t);

	// 改口令顺带踢掉旧会话，和 auth.ts 的 setPassword 行为一致。
	// 否则「我怀疑号被盗了，改个密码」这个动作是假的——旧 cookie 照样能用 30 天。
	const kicked = db.prepare('DELETE FROM sessions WHERE user = ?').run(name).changes;

	console.log(`✓ ${existed ? '已更新口令' : '已创建账号'}：${name}`);
	if (kicked) console.log(`  顺带清掉了 ${kicked} 个还在有效期内的会话`);
	console.log(`  库：${path.join(resolveDataDir(), DB_NAME)}`);
}

function cmdList(db) {
	const rows = db.prepare('SELECT name, created_at, updated_at FROM users ORDER BY name').all();
	if (!rows.length) {
		console.log('（还没有任何账号。用 `node scripts/admin.mjs set <账号> <密码>` 建一个。）');
		return;
	}
	console.log('账号\t创建时间\t最后改口令');
	for (const r of rows) console.log(`${r.name}\t${r.created_at}\t${r.updated_at}`);
	const n = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?').get(Date.now()).n;
	console.log(`\n共 ${rows.length} 个账号，${n} 个有效会话。`);
}

function cmdDel(db, args) {
	const name = (args[0] || '').trim();
	if (!name) die('用法：node scripts/admin.mjs del <账号>');
	const res = db.prepare('DELETE FROM users WHERE name = ?').run(name);
	db.prepare('DELETE FROM sessions WHERE user = ?').run(name);
	if (!res.changes) die(`没有这个账号：${name}`);
	console.log(`✓ 已删除 ${name}，它的会话一并失效。`);
}

async function main() {
	const [cmd, ...args] = process.argv.slice(2);

	if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
		console.log(
			[
				'管理员账号管理',
				'',
				'  node scripts/admin.mjs set <账号> [密码]   # 建账号或改口令',
				'  node scripts/admin.mjs list               # 列出账号',
				'  node scripts/admin.mjs del <账号>         # 删账号',
				'',
				'口令建议走环境变量，别进 shell 历史：',
				'  ADMIN_PASSWORD=xxx node scripts/admin.mjs set yjj',
			].join('\n'),
		);
		return;
	}

	const db = await openDb();
	try {
		if (cmd === 'set') await cmdSet(db, args);
		else if (cmd === 'list') cmdList(db);
		else if (cmd === 'del') cmdDel(db, args);
		else die(`不认识的命令：${cmd}（试 node scripts/admin.mjs help）`);
	} finally {
		db.close();
	}
}

main().catch((err) => die(err && err.message ? err.message : String(err)));
