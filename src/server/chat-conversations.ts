import type { APIRoute } from 'astro';
import { randomUUID } from 'node:crypto';
import {
	createConversation,
	isValidThreadId,
	isValidVisitorId,
	listConversations,
	renameConversation,
} from './agent-memory';

// 侧边栏「对话列表」接口：列 / 新建 / 重命名。
// 公开接口（聊天本身对未登录访客开放），用浏览器本地生成的匿名 visitorId 做归属隔离；
// 真正的标题长度、id 形状都在服务端再校验一遍。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const GET: APIRoute = async ({ url }) => {
	const visitorId = (url.searchParams.get('visitor') || '').trim();
	if (!isValidVisitorId(visitorId)) return json({ conversations: [] });
	const conversations = await listConversations(visitorId);
	return json({ conversations });
};

export const POST: APIRoute = async ({ request }) => {
	let body: { visitorId?: unknown; id?: unknown; title?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}
	const visitorId = typeof body?.visitorId === 'string' ? body.visitorId.trim() : '';
	if (!isValidVisitorId(visitorId)) return json({ error: '缺少访客标识' }, 400);

	let id = typeof body?.id === 'string' ? body.id.trim() : '';
	if (!id) id = `t-${randomUUID()}`;
	if (!isValidThreadId(id)) return json({ error: '对话标识不合法' }, 400);

	const title = typeof body?.title === 'string' ? body.title : undefined;
	try {
		const { conversation, created } = await createConversation(id, visitorId, title);
		return json({ conversation, created });
	} catch (err) {
		if ((err as { code?: string })?.code === 'FORBIDDEN') {
			return json({ error: '对话不属于当前访客' }, 403);
		}
		return json({ error: '创建对话失败' }, 500);
	}
};

export const PATCH: APIRoute = async ({ request }) => {
	let body: { visitorId?: unknown; id?: unknown; title?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}
	const visitorId = typeof body?.visitorId === 'string' ? body.visitorId.trim() : '';
	const id = typeof body?.id === 'string' ? body.id.trim() : '';
	const title = typeof body?.title === 'string' ? body.title : '';
	if (!isValidVisitorId(visitorId)) return json({ error: '缺少访客标识' }, 400);
	if (!isValidThreadId(id)) return json({ error: '对话标识不合法' }, 400);
	const clean = title.replace(/\s+/g, ' ').trim();
	if (!clean) return json({ error: '标题不能为空' }, 400);
	if (clean.length > 60) return json({ error: '标题不能超过 60 个字' }, 400);

	try {
		const conversation = await renameConversation(id, visitorId, clean);
		if (!conversation) return json({ error: '对话不存在' }, 404);
		return json({ conversation });
	} catch (err) {
		if ((err as { code?: string })?.code === 'FORBIDDEN') {
			return json({ error: '对话不属于当前访客' }, 403);
		}
		return json({ error: '重命名失败' }, 500);
	}
};
