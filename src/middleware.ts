import { defineMiddleware } from 'astro:middleware';
import { readSession, SESSION_COOKIE } from './server/auth';

// 项目里的第一个中间件。它做两件事，第二件是这次改造的**唯一一条安全边界**。
//
// 1. 把会话解析成 Astro.locals.admin，页面拿它决定要不要渲染编辑器。
// 2. 挡住 /api/content/* 和 /api/quiz/admin/* —— 未登录一律 401。
//
// 为什么这条边界必须存在：那三个写接口在 CONTENT_EDIT 时代**没有任何鉴权**，
// 靠的是「只监听 127.0.0.1」这条物理约束。合并成一套构建之后这条约束没了，
// 接口直接暴露在公网——谁都能改写磁盘上的正文。中间件就是替代它的那条防线。
// 但**不能只靠它**：每个写路由内部各自还有一道 requireAdmin()（见那些文件），
// 这里被误删或被绕过时不会静默变成开放接口。
//
// 题库管理接口（/api/quiz/admin/*）走的是同一套三层。它写的是 data/quiz.db 而不是
// 磁盘文章，但那个库里存着**只有这里才有**的东西（导入的题、我填的答案），
// 被外人删掉一样补不回来。

const GUARDED = /^\/api\/content\//;

// 题库管理接口（导入题目、填答案、删题）。和 /api/content/* 同等待遇。
//
// ⚠️ 绝不能图省事把上面那条改成 /^\/api\/quiz\//：/api/quiz/next 和
// /api/quiz/answer 是**公开**的（刷题页给访客用，见 astro.config.mjs 的
// quizApiIntegration 注释），一起锁上会让未登录访客的刷题页当场全挂。
const GUARDED_QUIZ = /^\/api\/quiz\/admin\//;

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const json = (data: unknown, status: number) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

/**
 * 同源校验，CSRF 兜底。
 *
 * 只检查「浏览器主动带上了 Origin 且它和本站不同」这一种情况——**没有 Origin 就不拦**。
 * 理由：curl、脚本、以及某些老客户端不发 Origin，拦了它们等于把 CLI 和测试一起挡在门外，
 * 而那正是合法用法。真正的浏览器跨站请求一定会带 Origin，所以该挡的一个没漏。
 *
 * SameSite=Lax 已经挡住了绝大部分 CSRF（跨站 POST 不会带上我们的 cookie），
 * 这一层是防「将来有人把 SameSite 改成 None」。
 */
function crossOrigin(request: Request, url: URL): boolean {
	if (!MUTATING.has(request.method)) return false;
	const origin = request.headers.get('origin');
	if (!origin) return false;
	try {
		return new URL(origin).host !== url.host;
	} catch {
		return true; // Origin 头的值根本不是个 URL —— 当成跨站
	}
}

export const onRequest = defineMiddleware(async (context, next) => {
	const { locals, url, request } = context;

	// 预渲染的页面（/about/、/quiz/、/chat/、/rss.xml 等）在**构建时**就被渲染完了，
	// 中间件在那一次渲染里也会跑，但那时根本没有 request —— Astro 会为每一次
	// 触碰 request.headers 打一条 WARN（"not available on prerendered pages"），
	// 八条警告糊在构建输出里，真出事的那条就找不着了。
	//
	// 而且这个分支在语义上本来就是对的：预渲染页面的产物是磁盘上的一个文件，
	// 运行时不会经过这里，那里也**不可能有登录态**。所以直接放行，
	// 让 locals.admin 保持未登录——和这些页面最终的样子一致。
	if (context.isPrerendered) {
		locals.admin = null;
		return next();
	}

	// 没带 cookie 就**一次库都不碰**。这是绝大多数请求（所有未登录访客）走的路，
	// 让它们完全不经过 sqlite，也就不会被 node:sqlite 的可用性牵连。
	const token = context.cookies.get(SESSION_COOKIE)?.value;
	locals.admin = token ? await readSession(token) : null;

	// 只有这些前缀要防跨站。公开的 /api/chat、/api/quiz/next、/api/quiz/answer
	// 刻意不加：它们没有「以你的身份做事」的语义，加一层只会让正常调用变脆。
	const guarded = GUARDED.test(url.pathname) || GUARDED_QUIZ.test(url.pathname);
	const authed = guarded || url.pathname.startsWith('/api/auth/');
	if (authed && crossOrigin(request, url)) {
		return json({ error: '跨站请求被拒绝' }, 403);
	}

	if (guarded && !locals.admin) {
		return json({ error: '请先登录' }, 401);
	}

	return next();
});
