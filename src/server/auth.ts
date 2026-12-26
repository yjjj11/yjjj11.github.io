import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { openDataDb, type Db } from './sqlite';

// 管理员登录。库在 data/site.db，和 quiz.db 分开。
//
// 为什么要分开而不是塞进 quiz.db：刷题那两张表是公开功能的一部分，
// 鉴权的 schema 变更没有任何理由去动它。两者的备份故事完全一样（同在 data/）。
//
// ⚠️ 这个站点是**公网 IP + http 明文**（大陆未备案，80/443 被封，没有域名、没有 HTTPS）。
// 由此而来的硬边界，改这里的代码之前先读一遍：
//   · 口令和会话 cookie **明文过网**，同网段可嗅探；
//   · cookie **不能加 Secure**（加了浏览器根本不会回传）。COOKIE_SECURE=1 是给
//     将来上了 HTTPS 留的开关，现在开它等于把人锁在门外；
//   · 密码是 4 位数字，公网会被扫。下面的限流把「几秒」拖成「几天」，
//     但挡不住针对性攻击。撞进来的人可以**直接改写磁盘上的文章正文**。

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

export const SESSION_COOKIE = 'zyj_sid';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// scrypt 参数。N=16384/r=8/p=1 是 Node 的默认档（约 50–80ms 一次），
// 对一个个人站足够，而且**刻意不用 node:crypto 之外的任何东西**——零新依赖。
const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;
// 默认 maxmem 是 32MB，而 N=16384/r=8 需要 128*16384*8 = 16MB，
// 加上 Node 自己的开销余量不多，显式抬到 64MB，免得调大 N 时撞上 "memory limit exceeded"。
const MAXMEM = 64 * 1024 * 1024;

const scryptAsync = promisify(scrypt) as (
	password: string,
	salt: Buffer,
	keylen: number,
	options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function getDb(): Promise<Db> {
	return openDataDb(DB_NAME, SCHEMA);
}

/**
 * 口令 → 自描述的哈希串：`scrypt$N$r$p$salt$hash`。
 *
 * 参数写进串里是为了**将来调参不用迁移**：老行按它自己记的参数验，
 * 新行按新参数写，两边同时能过。
 */
export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const derived = await scryptAsync(password, salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
	return [`scrypt`, N, R, P, salt.toString('base64'), derived.toString('base64')].join('$');
}

/**
 * 校验。**绝不抛错**——库里的行被手改坏、格式不认识，一律当「验不过」。
 * 抛出去会让登录接口 500，而 500 和 401 对攻击者的信息量是一样的，还不如统一。
 */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
	const parts = String(stored || '').split('$');
	if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

	const [, n, r, p, saltB64, hashB64] = parts;
	const salt = Buffer.from(saltB64, 'base64');
	const want = Buffer.from(hashB64, 'base64');
	if (!salt.length || !want.length) return false;

	let derived: Buffer;
	try {
		derived = await scryptAsync(password, salt, want.length, {
			N: Number(n),
			r: Number(r),
			p: Number(p),
			maxmem: MAXMEM,
		});
	} catch {
		return false; // 参数被改成了 scrypt 不接受的值
	}
	// 长度相等是 timingSafeEqual 的前置条件，不等直接假（长度不是秘密）
	if (derived.length !== want.length) return false;
	return timingSafeEqual(derived, want);
}

/**
 * 拼 Set-Cookie 的值。
 *
 * 刻意**手拼而不是走 Astro 的 cookies.set()**：这个路由直接 return Response，
 * 而「框架会不会把 cookies 并进我这个 Response」是框架行为，不是我能一眼看住的东西。
 * 手拼的话，登录接口回给浏览器的每一个字节都在这里写着。
 *
 * ⚠️ `Secure` 只有在 COOKIE_SECURE=1 时才加，因为站点现在是**明文 http**：
 * 带 Secure 的 cookie 浏览器会**直接丢弃**，症状是「登录提示成功、刷新又变未登录」，
 * 而且没有任何报错。等上了 HTTPS 再把这个开关打开。
 */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
	const parts = [
		`${SESSION_COOKIE}=${token}`,
		'Path=/',
		'HttpOnly',
		'SameSite=Lax',
		`Max-Age=${maxAgeSeconds}`,
	];
	if (process.env.COOKIE_SECURE === '1') parts.push('Secure');
	return parts.join('; ');
}

/**
 * 路由内部自己再查一遍登录态，返回 401 响应表示「放行不了」，null 表示可以继续。
 *
 * 为什么中间件已经拦了还要再拦一遍：中间件是**一处**判断，而它和这三个路由
 * 在代码上离得很远（一个在 src/middleware.ts，另三个在 src/server/）。
 * 哪天有人为了调个 bug 把中间件里那行注释掉，三个写接口就会**静默地**变成
 * 公网可写的开放接口，而且不会有任何测试或报错提醒——这个后果（磁盘上的正文
 * 被任意改写，且本站没有备份）比多写三行的代价大得多。
 */
export function requireAdmin(locals: App.Locals): Response | null {
	if (locals.admin) return null;
	return new Response(JSON.stringify({ error: '请先登录' }), {
		status: 401,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});
}

export interface AuthUser {
	name: string;
}

export async function findUser(name: string): Promise<{ name: string; pw_hash: string } | null> {
	const db = await getDb();
	const row = db.prepare('SELECT name, pw_hash FROM users WHERE name = ?').get(name);
	return (row as { name: string; pw_hash: string } | undefined) ?? null;
}

/** 建账号或改口令。CLI（scripts/admin.mjs）和测试都走这里。 */
export async function setPassword(name: string, password: string): Promise<void> {
	const db = await getDb();
	const now = new Date().toISOString();
	const hash = await hashPassword(password);
	db.prepare(
		`INSERT INTO users (name, pw_hash, created_at, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(name) DO UPDATE SET pw_hash = excluded.pw_hash, updated_at = excluded.updated_at`,
	).run(name, hash, now, now);
	// 改了口令就把这个人的所有会话踢掉：口令变更的语义应该包含「旧会话失效」，
	// 否则「我怀疑号被盗了，改个密码」这个动作是假的。
	await deleteSessionsFor(name);
}

export async function listUsers(): Promise<{ name: string; updated_at: string }[]> {
	const db = await getDb();
	return db.prepare('SELECT name, updated_at FROM users ORDER BY name').all() as {
		name: string;
		updated_at: string;
	}[];
}

export async function deleteUser(name: string): Promise<boolean> {
	const db = await getDb();
	const res = db.prepare('DELETE FROM users WHERE name = ?').run(name);
	await deleteSessionsFor(name);
	return res.changes > 0;
}

export async function countUsers(): Promise<number> {
	const db = await getDb();
	const row = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
	return row.n;
}

/**
 * 建会话。返回**原始 token**（要写进 cookie），库里只存它的 sha256。
 *
 * 存哈希的理由：库文件被读走（备份、误提交、路径穿越）时，拿到的是一堆哈希，
 * 换不来一个能用的会话。这里不需要签名密钥，所以也没有「密钥写进 .env
 * 被 Vite 序列化进 dist」那个坑——那个坑在本项目里踩过。
 */
export async function createSession(name: string): Promise<{ token: string; expiresAt: number }> {
	const db = await getDb();
	const token = randomBytes(32).toString('base64url');
	const now = Date.now();
	const expiresAt = now + SESSION_TTL_MS;

	db.prepare(
		'INSERT INTO sessions (token_hash, user, created_at, expires_at) VALUES (?, ?, ?, ?)',
	).run(sha256(token), name, now, expiresAt);

	// 顺手清一次过期会话。登录是低频率动作，放这儿不用额外定时器。
	db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);

	return { token, expiresAt };
}

/** 从 cookie 值解析出用户名。过期/不存在都返回 null。 */
export async function readSession(token: string): Promise<AuthUser | null> {
	if (!token) return null;
	const db = await getDb();
	const row = db
		.prepare('SELECT user, expires_at FROM sessions WHERE token_hash = ?')
		.get(sha256(token)) as { user: string; expires_at: number } | undefined;
	if (!row) return null;

	if (row.expires_at <= Date.now()) {
		// 过期了就顺手删掉，免得每次都白查一遍
		db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
		return null;
	}
	return { name: row.user };
}

export async function destroySession(token: string): Promise<void> {
	if (!token) return;
	const db = await getDb();
	db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

async function deleteSessionsFor(name: string): Promise<void> {
	const db = await getDb();
	db.prepare('DELETE FROM sessions WHERE user = ?').run(name);
}

// —— 登录限流 ——
//
// 内存 Map，按 IP 记失败次数。**重启进程即清空**，这是刻意的：
// 落盘的话就多了一张要清理、要迁移、要备份的表，而它保护的东西
// （一个个人站的登录口）不值得。多实例部署时这个方案会失效，到那时再换 Redis。
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

interface Attempt {
	count: number;
	/** 锁到什么时候（毫秒时间戳）。0 表示没锁。 */
	until: number;
}

const attempts = new Map<string, Attempt>();

/** 被锁着就返回还要等多少毫秒，否则 0。 */
export function lockRemaining(ip: string): number {
	const rec = attempts.get(ip);
	if (!rec || !rec.until) return 0;
	const left = rec.until - Date.now();
	if (left <= 0) {
		attempts.delete(ip);
		return 0;
	}
	return left;
}

/** 记一次失败，够了就上锁。返回是否**刚刚**被锁上。 */
export function recordFailure(ip: string): boolean {
	const rec = attempts.get(ip) ?? { count: 0, until: 0 };
	rec.count++;
	if (rec.count >= MAX_FAILURES) rec.until = Date.now() + LOCK_MS;
	attempts.set(ip, rec);
	return rec.count === MAX_FAILURES;
}

export function clearFailures(ip: string): void {
	attempts.delete(ip);
}

/** 给测试和排查用：当前锁状态快照。 */
export function __debugAttempts(): Record<string, Attempt> {
	return Object.fromEntries(attempts);
}
