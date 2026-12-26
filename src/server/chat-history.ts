import type { APIRoute } from 'astro';
import { getConversation, isValidThreadId, loadMessagesForView } from './agent-memory';

// 切换侧边栏里的历史对话时，按 conversationId 取回消息列表（用于回显气泡）。
// 消息本身是服务端记忆（data/agent.db）里的同一份数据，不再存在 localStorage 的唯一历史里。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const GET: APIRoute = async ({ url }) => {
	const id = (url.searchParams.get('id') || '').trim();
	const visitorId = (url.searchParams.get('visitor') || '').trim();
	if (!isValidThreadId(id)) return json({ error: '对话标识不合法' }, 400);

	const conv = await getConversation(id);
	if (conv && conv.visitorId && conv.visitorId !== visitorId) {
		return json({ error: '对话不属于当前访客' }, 403);
	}
	const messages = conv ? await loadMessagesForView(id) : [];
	return json({ messages });
};
