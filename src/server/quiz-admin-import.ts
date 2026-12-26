import type { APIRoute } from 'astro';
import { requireAdmin } from './auth';
import { normalizePastedHeadings, splitQuestions } from './quiz-extract';
import { importQuestions } from './quiz-db';

// 注入为 /api/quiz/admin/import（见 astro.config.mjs 的 adminIntegration）。
//
// 两种模式：
//   single —— 题干 / 答案各一个输入框，导入一道题
//   bulk   —— 粘一大段 Markdown，和笔记正文同一种写法（`### 题目` + 答案正文），
//             用**同一个切分器** splitQuestions 切。不另写一套解析的理由：
//             两套解析早晚会在围栏（``` 代码块）那种细节上分叉，
//             于是「粘进题库」和「写进笔记」对同一段文字给出不同的题。
//             标题也认 `++题目` 那种手写习惯——但那是**切分之前**的纯文本改写
//             （normalizePastedHeadings），切分本身仍然只有一套。
//
// 导入的题 origin = 'manual'，同步不会碰它们（见 quiz-db.ts 那三条 DELETE 的限定）。
// **要登录**：middleware.ts 的 GUARDED_QUIZ 先拦一道，这里再 requireAdmin 拦一道。

export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

const MAX_TEXT = 512 * 1024;
const MAX_QUESTION = 2000;
const MAX_LABEL = 50; // 学科 / 题型 / 章节
const MAX_GROUP = 100;

const DEFAULT_GROUP = '手动导入';

/** 去掉首尾空白；空串或含控制字符（含换行）视为无效——这类字段都是单行的 */
function clean(v: unknown, max: number): string | null {
	if (typeof v !== 'string') return null;
	const s = v.trim();
	if (!s || s.length > max) return null;
	for (const ch of s) {
		const c = ch.codePointAt(0)!;
		if (c < 0x20 || c === 0x7f) return null;
	}
	return s;
}

export const POST: APIRoute = async ({ request, locals }) => {
	const denied = requireAdmin(locals);
	if (denied) return denied;

	let body: {
		mode?: unknown;
		subject?: unknown;
		kind?: unknown;
		chapter?: unknown;
		group?: unknown;
		question?: unknown;
		answer?: unknown;
		text?: unknown;
	};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	// 学科/题型**不做白名单**：新学科、新题型本来就该能导进来。
	// overview() 是按 GROUP BY subject/kind 现算的，导进去就自动出现在下拉里，
	// 不需要第二个地方登记一次（那样早晚会漏）。
	const subject = clean(body?.subject, MAX_LABEL);
	if (!subject) return json({ error: '请填写学科（50 字以内，不能有换行）' }, 400);
	const kind = clean(body?.kind, MAX_LABEL);
	if (!kind) return json({ error: '请填写题型（50 字以内，不能有换行）' }, 400);
	// 章节也是必填，理由和上面那条「不做白名单」正好相反：章节**是**一套固定的分类，
	// 留空让新题落成「未分类」的话，下拉里那 33 道没答案的题之外又多一堆没主的题。
	// 前端那个框默认跟着侧边栏的章节走，绝大多数导入都不用动它。
	const chapter = clean(body?.chapter, MAX_LABEL);
	if (!chapter) return json({ error: '请填写章节（50 字以内，不能有换行）' }, 400);

	// 分组名可以不填，默认「手动导入」。它是 note_id / note_title 的来源，
	// 也是这批题在管理列表里认得出的名字。
	const group = body?.group === undefined ? DEFAULT_GROUP : clean(body.group, MAX_GROUP);
	if (!group) return json({ error: '分组名太长或含换行（100 字以内）' }, 400);

	const mode = body?.mode === 'bulk' ? 'bulk' : body?.mode === 'single' ? 'single' : '';
	if (!mode) return json({ error: '未知的导入方式' }, 400);

	try {
		let items: { question: string; answer: string }[];

		if (mode === 'single') {
			const question = clean(body?.question, MAX_QUESTION);
			if (!question) return json({ error: '请填写题干（2000 字以内，不能有换行）' }, 400);
			// 答案**允许为空**：导入一批「只有题目没有答案」的题是常见用法，
			// 它们进来就是 ready = 0，在管理里筛「只看没答案」补上。
			if (body?.answer !== undefined && typeof body.answer !== 'string') {
				return json({ error: '答案格式错误' }, 400);
			}
			const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
			if (answer.length > MAX_TEXT) return json({ error: '答案过长（上限 512 KB）' }, 413);
			items = [{ question, answer }];
		} else {
			if (typeof body?.text !== 'string') return json({ error: '请粘贴 Markdown' }, 400);
			const text = body.text.trim();
			if (!text) return json({ error: '请粘贴 Markdown' }, 400);
			if (text.length > MAX_TEXT) return json({ error: '粘贴的内容过长（上限 512 KB）' }, 413);

			// 切出来的没有题干也就算了——但**空答案要留下**（就是上面说的「只有题目」）
			const pairs = splitQuestions(normalizePastedHeadings(text));
			if (!pairs.length) {
				return json({ error: '没切出题目：每道题要用 `### 标题` 或 `++标题` 起头' }, 400);
			}
			// 同一批里题干重复时追加序号。id 是主键，不这么做第二条会把第一条盖掉，
			// 粘 10 道题只进来 9 道，而且悄无声息。和 extractQuestions 的处理一致。
			const seen = new Map<string, number>();
			items = pairs.map((p) => {
				const n = (seen.get(p.question) ?? 0) + 1;
				seen.set(p.question, n);
				return n === 1 ? p : { question: `${p.question}::${n}`, answer: p.answer };
			});
		}

		const imported = await importQuestions({ subject, kind, chapter, group, items });
		return json({ ok: true, imported, group });
	} catch (err) {
		return json({ error: `题库不可用：${(err as Error).message}` }, 500);
	}
};
