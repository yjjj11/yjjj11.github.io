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

	if (!usingOwnKey) {
		const ip = clientAddress || 'unknown';
		const d = today();
		const rec = usage.get(ip);
		if (!rec || rec.day !== d) {
			usage.set(ip, { day: d, count: 1 });
			remaining = FREE_LIMIT - 1;
		} else if (rec.count >= FREE_LIMIT) {
			return json(
				{
					error: `今日免费额度已用完（${FREE_LIMIT} 次/天），填写你自己的 API Key 可继续对话`,
					needKey: true,
				},
				429,
			);
		} else {
			rec.count++;
			remaining = FREE_LIMIT - rec.count;
		}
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
		});
	} catch {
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

	// 流式透传：SSE 原样转发给浏览器
	const headers: Record<string, string> = {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		'X-Accel-Buffering': 'no',
	};
	if (remaining !== null) headers['X-Chat-Remaining'] = String(Math.max(remaining, 0));

	return new Response(upstream.body, { headers });
};
