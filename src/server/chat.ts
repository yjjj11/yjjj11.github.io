import type { APIRoute } from 'astro';

// 这个文件被注入为 /api/chat 路由，两种构建都有（见 astro.config.mjs 的 chatApiIntegration）。
// 密钥从服务端环境变量读取（.env），永远不会出现在前端代码里。

export const prerender = false;

// 读取顺序很关键：先读真正的系统环境变量（systemd 的 Environment= 能随时改，不用重新构建），
// 没有再回退到 .env。密钥不会被编译进 dist，只在运行时读取。
const env = (name: string) => process.env[name] || (import.meta.env as Record<string, string>)[name] || '';

const API_BASE = env('DEEPSEEK_API_URL') || 'https://api.deepseek.com';
const MODEL = env('DEEPSEEK_MODEL') || 'deepseek-flash';
const FREE_LIMIT = Number(env('CHAT_FREE_LIMIT') || 20);
const MAX_TOKENS = Number(env('CHAT_MAX_TOKENS') || 1024);
// 上游超时。两个分开设是有意的：
//   · CONNECT_MS 管「连上但迟迟不吐第一个字」——超了就直接报错，前端还没开始画
//   · IDLE_MS 管「吐了一半卡住」——这时前端已经有内容了，得用一条 SSE 数据帧收尾
const CONNECT_MS = Number(env('CHAT_UPSTREAM_CONNECT_MS') || 15000);
const IDLE_MS = Number(env('CHAT_UPSTREAM_IDLE_MS') || 45000);

// 内存限流：IP → { 日期, 已用次数 }。进程重启即清零，个人站够用。
// 如果以后要多实例部署，把这里换成 Redis 计数即可。
const usage = new Map<string, { day: string; count: number }>();

const today = () => new Date().toISOString().slice(0, 10);

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const POST: APIRoute = async ({ request, clientAddress }) => {
	let body: { messages?: unknown; userKey?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const raw = Array.isArray(body?.messages) ? body.messages : [];
	if (!raw.length) return json({ error: '消息不能为空' }, 400);
	if (raw.length > 50) return json({ error: '对话过长，请清空后重试' }, 400);

	// 访客自带的 key 优先；没带就用服务端额度并限流
	const userKey = typeof body?.userKey === 'string' ? body.userKey.trim() : '';
	const serverKey = env('DEEPSEEK_API_KEY');
	const usingOwnKey = userKey.length > 0;
	const key = usingOwnKey ? userKey : serverKey;

	if (!key) {
		return json({ error: '服务端未配置密钥，请填写你自己的 API Key', needKey: true }, 503);
	}

	// 用服务端密钥时，回给前端一个剩余次数，方便在聊天窗里显示
	let remaining: number | null = null;

	// 额度怎么退：
	//   · 正常结束、用户中途点停止、模型超时 —— 全都不退。上游那边已经开始计费了，
	//     按「有没有吐出字」来退会把额度算成可以白刷的东西。
	//   · 只有「根本没连上上游」退一次，否则一次网络抖动就白扣一次。
	let refund: (() => void) | null = null;

	if (!usingOwnKey) {
		const ip = clientAddress || 'unknown';
		const d = today();
		let rec = usage.get(ip);
		if (!rec || rec.day !== d) {
			rec = { day: d, count: 0 };
			usage.set(ip, rec);
		}
		if (rec.count >= FREE_LIMIT) {
			return json(
				{
					error: `今日免费额度已用完（${FREE_LIMIT} 次/天），填写你自己的 API Key 可继续对话`,
					needKey: true,
				},
				429,
			);
		}
		rec.count++;
		remaining = FREE_LIMIT - rec.count;
		refund = () => {
			if (rec.count > 0) rec.count--;
		};
	}

	// 只透传白名单字段，防止客户端塞入任意参数
	const messages = raw
		.filter(
			(m): m is { role: string; content: string } =>
				!!m &&
				typeof m === 'object' &&
				((m as { role?: unknown }).role === 'user' ||
					(m as { role?: unknown }).role === 'assistant') &&
				typeof (m as { content?: unknown }).content === 'string',
		)
		.map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));

	if (!messages.length) return json({ error: '消息内容不合法' }, 400);

	let upstream: Response;
	try {
		upstream = await fetch(`${API_BASE}/chat/completions`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${key}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ model: MODEL, stream: true, max_tokens: MAX_TOKENS, messages }),
			// 两个信号都要绑（AbortSignal.any 需要 Node 22+，engines 已经要求 >=22.12）：
			//   · request.signal —— 用户点了停止 / 关了页面，node adapter 会 abort 它
			//   · timeout        —— 上游收下请求就不吭声了，不能无限等
			// 只绑 request.signal 的话，上游挂起时这个请求永远不返回；
			// 只绑 timeout 的话，用户点了停止，上游那边还在继续烧 token。
			signal: AbortSignal.any([request.signal, AbortSignal.timeout(CONNECT_MS)]),
		});
	} catch {
		// 一个 token 都没花，额度退回去（见上面 refund 的注释）
		if (refund) refund();
		return json({ error: '无法连接模型服务，请稍后再试' }, 502);
	}

	if (!upstream.ok || !upstream.body) {
		const detail = await upstream.text().catch(() => '');
		const msg =
			upstream.status === 401
				? 'API Key 无效或已过期'
				: `模型服务返回错误（${upstream.status}）`;
		return json({ error: msg, detail: detail.slice(0, 300) }, upstream.status === 401 ? 401 : 502);
	}

	// 流式透传：SSE 帧**一个字节都不改**，只是包一层。
	// 包的这三个理由缺一不可：
	//   1) 上游吐到一半卡住时能主动收尾，而不是让浏览器一直转圈
	//   2) 浏览器断开/点停止时把 cancel 传下去，别让上游继续烧 token
	//   3) 出错时发一条 error 数据帧再正常 close —— 直接 controller.error()
	//      的话，前端分不清是「模型挂了」还是「自己网络断了」，会误报成网络异常
	const upstreamReader = upstream.body.getReader();
	let idleTimer: ReturnType<typeof setTimeout> | undefined;

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const enc = new TextEncoder();
			const bump = () => {
				clearTimeout(idleTimer);
				idleTimer = setTimeout(() => {
					try {
						controller.enqueue(
							enc.encode(`data: ${JSON.stringify({ error: '模型响应超时，已中断' })}\n\n`),
						);
						controller.close();
					} catch {
						/* 已经关掉了 */
					}
					upstreamReader.cancel().catch(() => {});
				}, IDLE_MS);
			};

			bump();
			try {
				for (;;) {
					const { done, value } = await upstreamReader.read();
					if (done) break;
					bump();
					controller.enqueue(value);
				}
				controller.close();
			} catch {
				// 上游报错，或者上面两个信号之一把它 abort 了。
				// 静默收尾：前端「已停止」那条分支会处理，不需要再报错。
				try {
					controller.close();
				} catch {
					/* 已经关掉了 */
				}
			} finally {
				clearTimeout(idleTimer);
			}
		},
		cancel() {
			// 浏览器那边点了停止 / 关了页面
			clearTimeout(idleTimer);
			upstreamReader.cancel().catch(() => {});
		},
	});

	const headers: Record<string, string> = {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		'X-Accel-Buffering': 'no',
	};
	if (remaining !== null) headers['X-Chat-Remaining'] = String(Math.max(remaining, 0));

	return new Response(stream, { headers });
};
