import type { APIRoute } from 'astro';
import {
	clearFailures,
	createSession,
	findUser,
	hashPassword,
	lockRemaining,
	recordFailure,
	SESSION_TTL_MS,
	sessionCookie,
	verifyPassword,
} from './auth';

// POST /api/auth/login —— 登录，成功就下发会话 cookie。
// 常驻路由（不像 /api/content/* 那样挂在开关下），见 astro.config.mjs。

export const prerender = false;

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
	});

/** 一次失败固定拖这么久。见下面 recordFailure 的注释。 */
const FAIL_DELAY_MS = 300;

// 账号不存在时拿它来**照样跑一遍 scrypt**。
// 不这么做的话，「用户不存在」会立刻返回，而「密码错」要等 60ms 的 scrypt——
// 这个时间差就是一个能枚举用户名的信道。个人站上危害有限，但补上只要三行。
let dummyHash: string | null = null;
async function burnTime() {
	dummyHash ??= await hashPassword('__nonexistent__');
	await verifyPassword(dummyHash, 'x');
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
	let body: { name?: unknown; password?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const name = typeof body?.name === 'string' ? body.name.trim() : '';
	const password = typeof body?.password === 'string' ? body.password : '';
	if (!name || !password) return json({ error: '请填写账号和密码' }, 400);
	// 长度上限只是防「传个 10MB 的字符串让服务端去 scrypt」；口令本身没有复杂度要求。
	if (name.length > 64 || password.length > 256) return json({ error: '账号或密码过长' }, 400);

	const ip = clientAddress || 'unknown';

	const locked = lockRemaining(ip);
	if (locked > 0) {
		return json(
			{
				error: `登录尝试过多，请 ${Math.ceil(locked / 60000)} 分钟后再试`,
				retryAfter: Math.ceil(locked / 1000),
			},
			429,
			{ 'Retry-After': String(Math.ceil(locked / 1000)) },
		);
	}

	const user = await findUser(name);
	const ok = user ? await verifyPassword(user.pw_hash, password) : ((await burnTime()), false);

	if (!ok) {
		const justLocked = recordFailure(ip);
		// 每次失败都固定拖 300ms。这是**枚举的成本下限**：不加的话，公网上
		// 一个脚本每秒能试几百个口令；加了之后上限是每秒 3 个，配合 5 次即锁，
		// 4 位数字（10000 种）从「几秒」变成「几天」。它挡不住针对性攻击，只抬高门槛。
		await new Promise((r) => setTimeout(r, FAIL_DELAY_MS));
		// 文案刻意不说锁的是「账号」还是「来源」。实际锁的是 **IP**（见 auth.ts
		// 的 lockRemaining），所以这期间**正确口令也进不去**——写成「账号已锁定」
		// 会让人以为是自己账号的问题，跑去改密码，而真正的原因是换个账号来试也没用。
		return json(
			{ error: justLocked ? '尝试次数过多，15 分钟后再试' : '账号或密码不对' },
			justLocked ? 429 : 401,
		);
	}

	clearFailures(ip);
	const { token } = await createSession(user.name);
	return json({ ok: true, name: user.name }, 200, {
		'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)),
	});
};
