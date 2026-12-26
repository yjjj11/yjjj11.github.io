import type { APIRoute } from 'astro';
import { destroySession, SESSION_COOKIE, sessionCookie } from './auth';

// POST /api/auth/logout —— 删掉会话行，并把 cookie 清掉。
//
// 两件事都要做，少一件都会留下尾巴：
//   · 只清 cookie 不删行 → 库里堆着一堆还能用的会话，谁捡到 token 谁就是管理员
//   · 只删行不清 cookie → 浏览器一直带着一个死 token 发请求，白白让每次请求多查一次库
export const prerender = false;

export const POST: APIRoute = async ({ request, cookies }) => {
	const token = cookies.get(SESSION_COOKIE)?.value;
	if (token) await destroySession(token);

	return new Response(JSON.stringify({ ok: true }), {
		status: 200,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			// Max-Age=0 = 立刻过期。属性必须和当初下发时一致，否则浏览器认为
			// 是另一个 cookie，删不掉原来那个。
			'Set-Cookie': sessionCookie('', 0),
		},
	});
};
