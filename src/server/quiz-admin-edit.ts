import type { APIRoute } from 'astro';
import { requireAdmin } from './auth';
import { deleteQuestion, revertManualAnswer, saveManualAnswer, setChapter } from './quiz-db';

// 注入为 /api/quiz/admin/edit（见 astro.config.mjs 的 adminIntegration）。
//
// 四个动作共用一个路由，因为它们**操作的是同一行、同一批校验**，
// 拆成四个文件只会让 id 长度上限那类常量抄三遍。
//
//   save    存我填的答案（存完 ready = 1，这题就归到「已填」那一档，刷题抽得到）
//   revert  撤销我填的答案，退回笔记原文
//   chapter 给这题定章节（**派生的题也能改**，章节本来就是人工维度）
//   delete  删掉一道**导入的**题（派生的拒绝，理由见 quiz-db.ts）
//
// **要登录**：middleware.ts 的 GUARDED_QUIZ 先拦一道，这里再 requireAdmin 拦一道。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

/** 和 content-save.ts 的 MAX_BODY 对齐：都是往库里写一大段 Markdown。 */
const MAX_ANSWER = 512 * 1024;

/** id 是 `<分组>::<题干>` 拼出来的，题干上限 2000，所以这里给足。 */
const MAX_ID = 4096;

/** 和 quiz-admin-import.ts 的 MAX_LABEL 同一个口径（学科/题型/章节）。 */
const MAX_CHAPTER = 50;

const ACTIONS = new Set(['save', 'revert', 'chapter', 'delete']);

export const POST: APIRoute = async ({ request, locals }) => {
	const denied = requireAdmin(locals);
	if (denied) return denied;

	let body: { action?: unknown; id?: unknown; answer?: unknown; chapter?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const action = typeof body?.action === 'string' ? body.action : '';
	if (!ACTIONS.has(action)) return json({ error: '未知的操作' }, 400);

	const id = typeof body?.id === 'string' ? body.id.trim() : '';
	if (!id) return json({ error: '缺少题目 id' }, 400);
	if (id.length > MAX_ID) return json({ error: '题目 id 过长' }, 400);

	try {
		if (action === 'delete') {
			const res = await deleteQuestion(id);
			if (res === 'not-found') return json({ error: '没有这道题' }, 404);
			if (res === 'derived') {
				// 不给「删掉了」的错觉：派生的题下次同步就回来了，要它消失得去改笔记
				return json({ error: '这是笔记派生的题，删了下次同步会回来；要删请改笔记' }, 400);
			}
			return json({ ok: true, id, action });
		}

		if (action === 'revert') {
			const ok = await revertManualAnswer(id);
			if (!ok) return json({ error: '没有这道题' }, 404);
			return json({ ok: true, id, action });
		}

		if (action === 'chapter') {
			// 校验口径和导入那条一样：单行、非空、50 字以内。
			// 空章节不给过——「取消分类」真要做，是另一件事，别让它顺手发生。
			if (typeof body?.chapter !== 'string') return json({ error: '章节格式错误' }, 400);
			const chapter = body.chapter.trim();
			if (!chapter) return json({ error: '章节不能为空' }, 400);
			if (chapter.length > MAX_CHAPTER) return json({ error: '章节过长（上限 50 字）' }, 400);
			for (const ch of chapter) {
				const c = ch.codePointAt(0)!;
				if (c < 0x20 || c === 0x7f) return json({ error: '章节不能有换行' }, 400);
			}

			const ok = await setChapter(id, chapter);
			if (!ok) return json({ error: '没有这道题' }, 404);
			return json({ ok: true, id, action, chapter });
		}

		// save
		if (typeof body?.answer !== 'string') return json({ error: '答案格式错误' }, 400);
		const answer = body.answer.trim();
		if (!answer) return json({ error: '答案不能为空' }, 400);
		if (answer.length > MAX_ANSWER) return json({ error: '答案过长（上限 512 KB）' }, 413);

		const ok = await saveManualAnswer(id, answer);
		if (!ok) return json({ error: '没有这道题' }, 404);
		return json({ ok: true, id, action });
	} catch (err) {
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
