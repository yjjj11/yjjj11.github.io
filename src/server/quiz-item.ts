import type { APIRoute } from 'astro';
import { pathToFileURL } from 'node:url';
import { renderMarkdownBody } from './markdown';
import { answerOf, getQuestion } from './quiz-db';
import { noteAbs, sourceOf } from './quiz-view';

// 注入为 /api/quiz/item（见 astro.config.mjs 的 quizApiIntegration）。
//
// 总览里点开一道题时用：把**渲染好的答案**回去。**公开**接口，
// 和 /api/quiz/next、/api/quiz/answer 同一档——它只按 id 读 data/quiz.db 的只读路径，
// 碰不到 src/content/**，也不写任何东西。id 只当 SQL 参数用，不拼任何路径。
// 题干不回：浮层里它是纯文本（textContent），渲染答案才是这一条存在的理由。
//
// 为什么不把答案直接塞进 /api/quiz/list：列表一页 50 条，手填的答案上限 512KB
// （见 quiz-admin-edit.ts 的 MAX_ANSWER），每次翻页都渲染 50 份 markdown 是白烧 CPU。
// 渲染一次只在该看的时候发生，所以单开这一条。

export const prerender = false;

/** id 是 `<分组>::<题干>` 拼的，题干上限 2000——和 quiz-admin-edit.ts 的 MAX_ID 同一口径。 */
const MAX_ID = 4096;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const POST: APIRoute = async ({ request }) => {
	let body: { id?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const id = typeof body?.id === 'string' ? body.id.trim() : '';
	if (!id) return json({ error: '缺少题目 id' }, 400);
	if (id.length > MAX_ID) return json({ error: '题目 id 太长了' }, 400);

	try {
		const row = await getQuestion(id);
		if (!row) return json({ error: '没有这道题' }, 404);

		// **题干不渲染**：浮层里那一行本来就是纯文本（textContent 塞的），
		// 用户要的也是「点题目后跳出 md 渲染之后的**答案**」。
		// 少一次渲染，也少一个 `### ` 前缀要不要带的口径问题。
		//
		// 没答案的题（ready = 0）**不发答案 HTML**：它的 answer 是笔记正文里的
		// `> **待补充**` 占位符（导入的题则是空串），渲染出来是个引用块，
		// 而产品要的是一个**空**答案框 + 框外一句「管理员还没有设置答案」。
		// 顺带把那次渲染也省掉。
		const has = row.ready === 1;
		const answerHtml = has
			? // answerOf 而不是 row.answer：这题我要是自己填过答案，给我看的是我填的那份
				await renderMarkdownBody(answerOf(row), pathToFileURL(noteAbs(row.note_id)))
			: '';

		return json({
			ok: true,
			id: row.id,
			subject: row.subject,
			kind: row.kind,
			chapter: row.chapter,
			answerHtml,
			// 前端靠它决定「框里放 HTML」还是「留空框 + 框外提示」
			ready: row.ready,
			source: sourceOf(row),
		});
	} catch (err) {
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
