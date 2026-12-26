import type { APIRoute } from 'astro';
import { readViews, recordView } from './views-db';

// /api/views —— 自建浏览量。**公开接口**，不需要登录（每个访客的每次浏览都要计数，
// 而绝大多数访客没有账号）。
//
// 公开 + 能写，所以要交代一句它能被滥用到什么程度：它只往 data/views.db 自己的
// 一张表里加数字，碰不到 src/content/**、碰不到题库、碰不到认证。最坏的结果是
// 浏览量被刷得很难看——是观感问题，不是数据损坏。所以这里的防护是**限流**，
// 不是鉴权：鉴权解决不了「匿名访客要计数」这个需求本身。
//
// ⚠️ 它**不在** middleware.ts 的 GUARDED / GUARDED_QUIZ 名单里，这是对的：
// 那两条正则分别管 /api/content/* 和 /api/quiz/admin/*，别把这条塞进去。
// 而且它也不匹配那两条正则（/api/views 不在任何一条的前缀下），不用改中间件。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

/**
 * 只认站内页面路径。
 *
 * 客户端发的是 location.pathname，所以形状是固定的：以 / 开头、不带查询串、
 * 不带井号。这里卡死这个形状，是为了不让这个接口变成一张「谁都能往里塞任意
 * 字符串」的表——path 是主键，一个乱填的 path 就是表里一行永远清不掉的脏数据。
 */
function normalizePath(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const p = raw.trim();
	if (!p.startsWith('/') || p.startsWith('//')) return null; // //host 是协议相对地址，不是站内路径
	if (p.length > 300) return null;
	if (p.includes('?') || p.includes('#')) return null;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f]/.test(p)) return null; // 控制字符：日志和终端里会出事
	return p;
}

// 每 IP 的计数上限。**不是安全边界**，只是不让一个失控的脚本或爬虫把数字顶到
// 很离谱的地方。窗口是滑不动的固定窗口——对「别太离谱」这个目标足够，不值得
// 为它引入一套令牌桶。
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const hits = new Map<string, { start: number; count: number }>();

/**
 * 过期条目会一直躺在 Map 里（和 chat.ts 的 usage 一样）。那个是按 IP 一天一条、
 * 增长很慢；这个每个 IP 每分钟一条、而且是被**全网**的爬虫打的，所以多一步清理：
 * 攒够 1024 条就把过期的扫掉。摊下来是每 IP 摊销 O(1)，不会变成热点。
 */
function sweep(now: number): void {
	if (hits.size < 1024) return;
	for (const [ip, rec] of hits) {
		if (now - rec.start >= WINDOW_MS) hits.delete(ip);
	}
}

function allowed(ip: string): boolean {
	const now = Date.now();
	const rec = hits.get(ip);
	if (!rec || now - rec.start >= WINDOW_MS) {
		sweep(now);
		hits.set(ip, { start: now, count: 1 });
		return true;
	}
	if (rec.count >= MAX_PER_WINDOW) return false;
	rec.count++;
	return true;
}

/**
 * 记一次浏览。
 *
 * 被限流时**照样 200、照样把数字给出去**，只是这一次不 +1。理由：页面上的
 * 浏览量不该因为限流而显示不出来——那是把一个纯粹的统计细节升级成了一次
 * 可见的故障。限流只影响「这次算不算数」，不影响「能不能看到」。
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
	let body: { path?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const path = normalizePath(body?.path);
	if (!path) return json({ error: '路径不合法' }, 400);

	const ip = clientAddress || 'unknown';
	return json(allowed(ip) ? await recordView(path) : await readViews(path));
};
