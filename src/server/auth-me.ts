import type { APIRoute } from 'astro';

// GET /api/auth/me —— 当前登录态。给 /admin/ 页的脚本用，也方便手工 curl 排查。
//
// 刻意**不返回任何会话细节**（过期时间、token 前缀都没有）：这个接口是
// 「我现在是不是管理员」这一个布尔值的出口，多给一个字段就多一个泄漏面。
export const prerender = false;

export const GET: APIRoute = ({ locals }) =>
	new Response(JSON.stringify({ authed: !!locals.admin, name: locals.admin?.name ?? null }), {
		status: 200,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			// 这个响应和 cookie 绑定，被任何中间缓存存下来都会串号
			'Cache-Control': 'no-store',
		},
	});
