import type { APIRoute } from 'astro';
import { pathToFileURL } from 'node:url';
import { renderMarkdownBody } from './markdown';
import { answerOf, recordAnswer } from './quiz-db';
import { noteAbs, sourceOf } from './quiz-view';

// 注入为 /api/quiz/answer。记一次「会 / 不会」，并把答案渲染好回给前端。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const POST: APIRoute = async ({ request }) => {
	let body: { id?: unknown; knew?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const id = typeof body?.id === 'string' ? body.id : '';
	if (!id) return json({ error: '缺少题目 id' }, 400);
	// 刻意只收布尔：前端要是把 "true" 这种字符串塞进来，宁可报错也不要静默当成正确。
	if (typeof body?.knew !== 'boolean') return json({ error: 'knew 必须是布尔值' }, 400);

	try {
		const res = await recordAnswer(id, body.knew);
		// 库里没有这道题。id 是前端回传的，所以必须真的查过才认——
		// 不能拿它去拼任何路径。
		if (!res) return json({ error: '没有这道题' }, 404);

		const { row, stats } = res;
		// 没答案的题（ready = 0）现在也抽得到（见 quiz-db.ts 的 drawQuestion），
		// 这时**不发答案 HTML**：这些题的 answer 是笔记正文里的 `> **待补充**` 占位符，
		// 渲染出来会是个引用块，而产品要的是一个空框 + 框外一句提示。
		// 顺带把那次 markdown 渲染也省掉。
		//
		// ⚠️ 这一次「会 / 不会」**照常记账**（recordAnswer 已经把 times/correct 写进去了）：
		// 没答案的题也是题，用户点了「不会」，那一下就是他真实的判断。
		// 页面上不显示这两个计数器（2026-09-24 拿掉的），但数据是连续的。
		const has = row.ready === 1;
		const html = has
			? // answerOf 而不是 row.answer：这题我要是自己填过答案，给我看的是我填的那份
				await renderMarkdownBody(answerOf(row), pathToFileURL(noteAbs(row.note_id)))
			: '';

		return json({
			ok: true,
			id: row.id,
			knew: body.knew,
			// 前端靠它决定「灌 HTML」还是「留空框 + 提示」
			ready: row.ready,
			answerHtml: html,
			source: sourceOf(row),
			// 这一道题自己的战绩，页面可以用来显示「这题你答对过 2/3 次」
			item: { times: row.times, correct: row.correct },
			stats,
		});
	} catch (err) {
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
