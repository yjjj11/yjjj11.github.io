import type { APIRoute } from 'astro';
import { type AnswerState, listQuestions, overview } from './quiz-db';

// 注入为 /api/quiz/list（见 astro.config.mjs 的 quizApiIntegration）。
//
// 列给刷题页的**总览**界面用：按 学科 / 题型 / 章节 / 答案状态 筛题。
// 前三个筛选和侧边栏那几个下拉是**同一组参数**（同一个 subject / kind / chapter 列），
// 所以「复用了原来的筛选」不是巧合，是真的走同一条 WHERE。
//
// **公开接口，没有 requireAdmin，也不在 GUARDED_QUIZ 里**（总览对所有人开放，
// 2026-09-25 改的）。它原来是 /api/quiz/admin/list，归 adminIntegration 管；
// 挪到这里时就**只剩读**了——导入 / 改答案 / 删题仍然是 /api/quiz/admin/*，
// 那三个的守卫一个字都没动。
//
// 返回体里带 answer / manual_answer 全文，这不是泄漏：这两段文本本来就是公开的，
// 刷题页点「会 / 不会」就会把同一段渲染出来，总览的弹窗渲染的也是它。
// 真正需要守的边界是**写**，不是读。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

/** 一页 50 条。人工翻的，不需要无限流；返回体里带答案全文，所以也不能太大。 */
const LIMIT = 50;

export const GET: APIRoute = async ({ request }) => {
	const url = new URL(request.url);
	const str = (k: string) => {
		const v = url.searchParams.get(k);
		return v && v.trim() ? v.trim() : undefined;
	};

	// 未知的 state 一律当 'all'，不报错：这个是筛选器，不是写入，
	// 前端传了个没见过的值只该退化成「不筛」。
	const raw = str('state');
	const state: AnswerState = raw === 'unanswered' || raw === 'answered' ? raw : 'all';
	const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));

	const subject = str('subject');

	try {
		const { rows, total } = await listQuestions({
			subject,
			kind: str('kind'),
			chapter: str('chapter'),
			state,
			limit: LIMIT,
			offset,
		});
		// facets 跟着回去：侧边栏三个下拉的计数和更新，还有导入表单那几个
		// datalist 的候选，全靠它。stats 也一起带上：「待补充 N 题」那行靠它显示，
		// 而且它**不受当前筛选影响**——要的正是「整个题库还剩多少没填」。
		// ⚠️ subject 要传给 overview：题型和章节两个 facet 是**按学科**列的
		// （学科 → 章节这条层级，理由见 quiz-db.ts 的 overview）。
		const { stats, subjects, kinds, chapters } = await overview({ subject });

		return json({ ok: true, rows, total, offset, limit: LIMIT, stats, subjects, kinds, chapters });
	} catch (err) {
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
