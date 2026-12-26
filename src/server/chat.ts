import type { APIRoute } from 'astro';
import { randomUUID } from 'node:crypto';
import { runAgent, startWarmup, type AgentEvent } from './agent';
import { isValidThreadId, isValidVisitorId } from './agent-memory';

// 这个文件被注入为 /api/chat 路由（见 astro.config.mjs 的 chatApiIntegration）。
// 密钥从服务端环境变量读取，永远不会出现在前端代码里。
//
// 2026-12 重构：原来是「拿到 messages 原样转发给 DeepSeek」，现在改成
// LangGraph ReAct Agent（src/server/agent.ts）：
//   · 记忆：data/agent.db 按 threadId 存对话历史（agent-memory.ts）
//   · RAG：data/rag.db 向量库（SQLite + 本地 BGE 嵌入模型），由 search_knowledge 工具检索
//   · 工具调用：search_knowledge / read_article / list_articles
// 本文件仍然只负责鉴权、限流、SSE 协议转换和超时看门狗，保持原来的接口形状不变。

export const prerender = false;

// 读取顺序很关键：先读真正的进程环境（systemd 的 Environment= / scripts/start.mjs
// 从 secrets.env 注入的），没有再回退到 import.meta.env。
//
// ⚠️ 那个回退**不安全，别往里放机密**：import.meta.env 在构建时就被 Vite 序列化
// 成了 dist/server 里的一段对象字面量，而它喂的就是 .env 的内容。所以 .env 里的
// 任何东西都等于写死在产物里。密钥因此放在 secrets.env —— 文件名不匹配 .env*，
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
// 另外 Agent 在一次回答里可能多次调用模型（思考→工具→再思考），每次调用各有一份预算。
const MAX_TOKENS = Number(env('CHAT_MAX_TOKENS') || 8192);
// 上游超时。CONNECT_MS 管「发出请求后多久还没出第一个事件」，IDLE_MS 管
// 「流中途停多久算卡死」。Agent 模式下工具调用（尤其是首次构建 RAG 索引/加载
// 嵌入模型）可能有一段安静期，所以每收到一个事件（包括 tool_start / reasoning 帧）
// 都会重新计时，并切到 IDLE_MS。
const CONNECT_MS = Number(env('CHAT_UPSTREAM_CONNECT_MS') || 15000);
const IDLE_MS = Number(env('CHAT_UPSTREAM_IDLE_MS') || 45000);

// 内存限流：IP → { 日期, 已用次数 }。进程重启即清零，个人站够用。
const usage = new Map<string, { day: string; count: number }>();

const today = () => new Date().toISOString().slice(0, 10);

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

function friendlyError(err: unknown): string {
	const e = err as { status?: number; response?: { status?: number }; message?: string };
	const status = e?.status ?? e?.response?.status;
	if (status === 401) return 'API Key 无效或已过期';
	if (status === 402) return '模型服务余额不足';
	if (status === 429) return '模型服务请求过于频繁，请稍后再试';
	const msg = e?.message ? String(e.message) : '模型服务异常，请稍后再试';
	return `模型服务出错：${msg.slice(0, 200)}`;
}

export const POST: APIRoute = async ({ request, clientAddress, locals }) => {
	let body: {
		message?: unknown;
		threadId?: unknown;
		visitorId?: unknown;
		userKey?: unknown;
		regenerate?: unknown;
		messages?: unknown;
	};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const regenerate = body?.regenerate === true;
	let message = typeof body?.message === 'string' ? body.message.trim() : '';

	// 兼容旧版前端：以前发的是完整 messages 数组。取最后一条用户消息，threadId 由前端补。
	if (!message && !regenerate && Array.isArray(body?.messages)) {
		const raw = body.messages;
		if (raw.length > 50) return json({ error: '对话过长，请清空后重试' }, 400);
		for (let i = raw.length - 1; i >= 0; i--) {
			const m = raw[i] as { role?: unknown; content?: unknown } | null;
			if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
				message = m.content.trim();
				break;
			}
		}
	}

	if (!message && !regenerate) return json({ error: '消息不能为空' }, 400);
	if (message.length > 8000) message = message.slice(0, 8000);

	// 会话标识（前端 localStorage 里生成并持久化）。没有/不合法就生成一个，
	// 通过响应头 X-Chat-Thread 返回；新前端会自己带。
	let threadId = typeof body?.threadId === 'string' ? body.threadId.trim() : '';
	if (!threadId || !isValidThreadId(threadId)) {
		threadId = `t-${randomUUID()}`;
	}
	const visitorId =
		typeof body?.visitorId === 'string' && isValidVisitorId(body.visitorId.trim())
			? body.visitorId.trim()
			: '';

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
	//   · 正常结束、用户中途点停止、模型超时 —— 全都不退。上游那边已经开始计费了。
	//   · 只有「根本没连上上游」退一次，否则一次网络抖动就白扣一次。
	let refund: (() => void) | null = null;

	// 登录的人**不占**每 IP 的每日额度。
	// 判据是 locals.admin（中间件解析的会话），**不是**任何前端传来的东西。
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

	const encoder = new TextEncoder();
	const requestSignal = request.signal;
	const idleCtl = new AbortController();
	const combined = AbortSignal.any([requestSignal, idleCtl.signal]);

	let closed = false;
	let timedOut = false;
	let idleTimer: ReturnType<typeof setTimeout> | undefined;

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const write = (text: string) => {
				if (closed) return;
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					closed = true;
				}
			};
			const send = (obj: unknown) => write(`data: ${JSON.stringify(obj)}\n\n`);
			const sendDelta = (field: 'content' | 'reasoning_content', delta: string) =>
				send({ choices: [{ delta: { [field]: delta } }] });
			const close = () => {
				if (closed) return;
				closed = true;
				try {
					controller.close();
				} catch {
					/* 已经关掉了 */
				}
			};

			let gotFirstEvent = false;
			const bump = () => {
				clearTimeout(idleTimer);
				idleTimer = setTimeout(
					() => {
						timedOut = true;
						send({ error: '模型响应超时，已中断' });
						close();
						idleCtl.abort();
					},
					gotFirstEvent ? IDLE_MS : CONNECT_MS,
				);
			};

			const onUserAbort = () => {
				idleCtl.abort();
				close();
			};
			if (requestSignal.aborted) onUserAbort();
			else requestSignal.addEventListener('abort', onUserAbort, { once: true });

			let emitted = false;
			bump();
			try {
				await runAgent({
					message,
					threadId,
					visitorId,
					apiKey: key,
					model: MODEL,
					baseURL: API_BASE,
					maxTokens: MAX_TOKENS,
					regenerate,
					signal: combined,
					userSignal: requestSignal,
					onEvent: (ev: AgentEvent) => {
						if (closed) return;
						gotFirstEvent = true;
						bump();
						if (ev.type === 'content') {
							if (!ev.delta) return;
							emitted = true;
							sendDelta('content', ev.delta);
						} else if (ev.type === 'reasoning') {
							if (!ev.delta) return;
							emitted = true;
							sendDelta('reasoning_content', ev.delta);
						} else if (ev.type === 'tool_start') {
							emitted = true;
							send({ type: 'tool_start', name: ev.name });
						} else if (ev.type === 'tool_end') {
							emitted = true;
							send({ type: 'tool_end', name: ev.name });
						}
					},
				});
				if (!closed && !timedOut) {
					send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
					write('data: [DONE]\n\n');
					close();
				}
			} catch (err) {
				if (timedOut || requestSignal.aborted) {
					// 超时帧已经发过；用户点停止则静默收尾，和服务端记忆里保留半截内容一致
					close();
				} else {
					if (!emitted && refund) refund();
					send({ error: friendlyError(err) });
					close();
				}
			} finally {
				clearTimeout(idleTimer);
				requestSignal.removeEventListener('abort', onUserAbort);
			}
		},
		cancel() {
			closed = true;
			clearTimeout(idleTimer);
			idleCtl.abort();
		},
	});

	const headers: Record<string, string> = {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-cache, no-transform',
		'X-Accel-Buffering': 'no',
		'X-Chat-Thread': threadId,
	};
	if (remaining !== null) headers['X-Chat-Remaining'] = String(Math.max(remaining, 0));
	// 单独一个头，而不是把 X-Chat-Remaining 塞成 "unlimited"：
	// 那个头的值一直是纯数字，前端拿它做算术和显示，混进字符串会让老代码显示成
	// 「今日剩余 unlimited 次免费额度」。新头只表示一件事，两边都简单。
	if (unlimited) headers['X-Chat-Unlimited'] = '1';

	return new Response(stream, { headers });
};

// 服务启动/首次加载路由时顺手把嵌入模型和索引预热起来。
// DATA_DIR 被设成临时目录时（测试）跳过，避免每次测试都往临时目录下载模型。
if (!process.env.DATA_DIR) startWarmup();
