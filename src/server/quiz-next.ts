import type { APIRoute } from 'astro';
import { pathToFileURL } from 'node:url';
import { renderMarkdownBody } from './markdown';
import { drawQuestion, overview } from './quiz-db';
import { noteAbs, sourceOf } from './quiz-view';

// 注入为 /api/quiz/next（见 astro.config.mjs 的 quizApiIntegration）。
// **公开**：不像 /api/content/* 那样要求登录——刷题页是给访客用的，
// 而它只写自己那张库表，碰不到 src/content/**，被调用的后果最多是题库计数变了。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

// 空字符串视同「不筛」——前端下拉的「全部」传的就是空串
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export const POST: APIRoute = async ({ request }) => {
	let body: { subject?: unknown; kind?: unknown; chapter?: unknown; lastId?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const subject = str(body?.subject);

	try {
		const row = await drawQuestion({
			subject,
			kind: str(body?.kind),
			chapter: str(body?.chapter),
			lastId: str(body?.lastId),
		});
		// subject 要传给 overview：题型和章节两个 facet 是按学科列的（见 quiz-db.ts）。
		// 刷题模式下拿到的也是这份——卡片上那三个筛选用的就是同一条口径。
		const view = await overview({ subject });

		// 池子空了（筛选太窄、或者全刷完了）不是错误：返回 question: null，
		// 让页面说一句「这个筛选下没有可刷的题了」。
		if (!row) return json({ question: null, ...view });

		// 题干也是 markdown（标题行可能带行内 code），用和笔记页一样的渲染器——
		// 但不带 `### `，否则会渲染出一个卡片里不该有的 h3 标题。
		const html = await renderMarkdownBody(row.question, pathToFileURL(noteAbs(row.note_id)));

		return json({
			question: {
				id: row.id,
				subject: row.subject,
				kind: row.kind,
				chapter: row.chapter,
				html,
				source: sourceOf(row),
			},
			...view,
		});
	} catch (err) {
		// 主要就是「这台机器没有 node:sqlite」和开库/同步失败。原样带出消息，
		// 好过让人面对一个光秃秃的 500。
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
