import type { APIRoute } from 'astro';

// 这个文件被注入为 /api/chat 路由，两种构建都有（见 astro.config.mjs 的 chatApiIntegration）。
// 密钥从服务端环境变量读取，永远不会出现在前端代码里。

export const prerender = false;

// 读取顺序很关键：先读真正的进程环境（systemd 的 Environment= / scripts/start.mjs
// 从 secrets.env 注入的），没有再回退到 import.meta.env。
//
// ⚠️ 那个回退**不安全，别往里放机密**：import.meta.env 在构建时就被 Vite 序列化
// 成了 dist/server 里的一段对象字面量，而它喂的就是 .env 的内容。所以 .env 里的
// 任何东西都等于写死在产物里（实测：dist/server/chunks/chat_*.mjs 里出现过一行
// 明文的 DEEPSEEK_API_KEY）。密钥因此放在 secrets.env —— 文件名不匹配 .env*，
// Vite 不读它，也就进不了 dist。详见 scripts/start.mjs 顶上的说明。
//
// 回退本身留着是有用的（非机密的 URL / 模型名从 .env 进来很顺手），
// 但它是**编译期**的值：改了 .env 必须重新构建才生效。
const env = (name: string) => process.env[name] || (import.meta.env as Record<string, string>)[name] || '';

const API_BASE = env('DEEPSEEK_API_URL') || 'https://api.deepseek.com';
const MODEL = env('DEEPSEEK_MODEL') || 'deepseek-flash';
const FREE_LIMIT = Number(env('CHAT_FREE_LIMIT') || 20);
// 这个数**不是**「回答长度上限」，是「推理 + 回答」的总预算——deepseek-flash 是
// 推理模型，正文之前先吐几千字 reasoning_content，那些也走 max_tokens。
// 实测同一个问题（SPSC 伪共享，要求三行 + 一个 C++ 例子）：
//   1024 → 推理 3796 字、正文 0 字、finish_reason=length
//   4096 → 推理 15054 字、正文 0 字、finish_reason=length
//   8192 → 推理 19033 字、正文 843 字、finish_reason=stop
// 也就是说 1024 那种量级下**永远拿不到正文**，前端只会显示「没有收到回复」。
// 8192 仍然可能被推理吃光（模型花多少推理是不确定的），所以前端也做了兜底：
// 见 chat.astro 里 rsn 那一段。
const MAX_TOKENS = Number(env('CHAT_MAX_TOKENS') || 8192);
// 上游超时。两个分开设是有意的，分界线是**响应头**：
//   · CONNECT_MS 管「响应头到达之前」——连不上、上游收下请求不吭声。超了直接报错，
//     这时前端一个字都还没开始画。它**不是**「第一个字节」的时限，那是 IDLE_MS 的活。
//   · IDLE_MS 管「响应头之后每两个 chunk 之间的间隔」——吐了一半卡住。这时前端
//     已经有内容了，得用一条 SSE 数据帧收尾（见 stream 里的 bump，每个 chunk 都重新计时）。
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

export const POST: APIRoute = async ({ request, clientAddress, locals }) => {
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

	// 登录的人**不占**每 IP 的每日额度。
	//
	// 注意这里不限的只是「次数」，用的**还是服务端那个 key**（你自己的 DEEPSEEK_API_KEY）——
	// 没有新增任何存 key 的地方，前端也不会因为登录而拿到什么凭据。
	// 换句话说：登录放宽的是「你自己用」，不是「把服务端额度送给别人」。
	//
	// 判据是 locals.admin（中间件解析的会话），**不是**任何前端传来的东西——
	// 客户端说自己是谁一概不算数。
	const unlimited = !!locals.admin && !usingOwnKey;

	if (!usingOwnKey && !unlimited) {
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

	// 连接超时必须是**手工的** AbortController，拿到响应头就解除。
	//
	// 这里原先是 AbortSignal.timeout(CONNECT_MS)，而那个东西不是「连接超时」，
	// 是**总时长**上限：它从创建那一刻起计时，15 秒后无条件触发，跟流还在不在动
	// 毫无关系。而这个 signal 一直绑在 fetch 上，连响应头都收到了也照样管着
	// response.body 的读取——于是它实际是一把把流砍在 15 秒的断头台。
	//
	// 为什么以前没暴露：MAX_TOKENS 是 1024，正文永远生不出来，整个请求 5 秒就完了，
	// 15 秒那把刀根本落不下来。把预算改对以后，一个正常回答要吐 24 秒
	// （实测：8192 → 推理 19033 字 + 正文 843 字），于是每一条回复都在第 15 秒
	// 被拦腰截断，一个字都到不了前端。
	//
	// 连上之后的停滞不该由它管——那是下面 IDLE_MS 看门狗的活，而那个看门狗
	// 每个 chunk 都会重新计时（见 stream 里的 bump），这才是「空闲」该有的语义。
	const connectCtl = new AbortController();
	const connectTimer = setTimeout(() => connectCtl.abort(), CONNECT_MS);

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
			//   · request.signal —— 用户点了停止 / 关了页面，node adapter 会 abort 它。
			//     这个**必须全程绑着**，拿到响应头也不能解，否则流式响应过半时
			//     点停止就没有任何作用了。
			//   · connectCtl     —— 只管响应头到达之前那一段（连不上、上游不吭声）。
			signal: AbortSignal.any([request.signal, connectCtl.signal]),
		});
	} catch {
		// 一个 token 都没花，额度退回去（见上面 refund 的注释）
		if (refund) refund();
		return json({ error: '无法连接模型服务，请稍后再试' }, 502);
	} finally {
		// 头已经到了，连接阶段结束：撤掉这把刀，别让它跟到 body 上去。
		clearTimeout(connectTimer);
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
	// 单独一个头，而不是把 X-Chat-Remaining 塞成 "unlimited"：
	// 那个头的值一直是纯数字，前端拿它做算术和显示，混进字符串会让老代码显示成
	// 「今日剩余 unlimited 次免费额度」。新头只表示一件事，两边都简单。
	if (unlimited) headers['X-Chat-Unlimited'] = '1';

	return new Response(stream, { headers });
};
