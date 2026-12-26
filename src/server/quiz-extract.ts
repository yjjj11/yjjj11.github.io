import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { root } from 'astro:config/server';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { loadContentIndex } from './content-index';
import { renderMarkdownBody } from './markdown';

// 从笔记里拆题。**纯解析，不调模型**——这条是整个题库能长期可信的前提：
// 题库永远是笔记的派生物，笔记改一个字，重新同步就能得到对应的题库。
//
// 结构约定（三篇计组笔记实测无一例外）：
//   `### 标题` 是题目，到下一个 `##` / `###` 之前是答案。
// 学科取 frontmatter 的 category（所以将来新增学科**不用改这个文件**），
// 题型取来源文件（见 KIND_BY_NOTE，新增题型就是加一行）。

/**
 * 提取逻辑的版本号。任何会改变拆题结果的改动（切分规则、题型映射、id 规则）
 * 都必须把它 +1——否则旧指纹还留在库里，进程重启也会被短路掉，改动永远不生效。
 */
export const SYNC_VERSION = '1';

// 题型按笔记分。用 id（文件名主干）而不是文件名，和 loadContentIndex 的口径一致。
const KIND_BY_NOTE: Record<string, string> = {
	'computer-organization-concepts': '辨析对比',
	'computer-organization-processes': '流程模拟',
	'computer-organization-classification': '详情举例',
};

// 兜底：将来新加的笔记没登记题型时先落进这一桶，题库不会因此漏题。
const KIND_DEFAULT = '未分类';

export interface QuizQuestion {
	/** `<笔记 id>::<题干>`。稳定且可读，不用哈希。 */
	id: string;
	noteId: string;
	noteTitle: string;
	subject: string;
	kind: string;
	/** 笔记内第几道（从 0 起），只用于排序展示 */
	ordinal: number;
	/** 笔记内那个 h3 的 id；null = 没对上，回链退化成不带锚点 */
	anchor: string | null;
	question: string;
	answer: string;
	/** 1 = 可刷；0 = 答案只剩「待补充」，抽题时跳过 */
	ready: number;
}

/**
 * 笔记目录的廉价指纹：**只 readdir + stat，不读文件内容**。
 *
 * 这是「每次请求都检查要不要同步」能成立的关键——同步本身要读三篇全文再渲染三遍，
 * 不可能每个请求都做一遍。所以先用指纹短路，只有真变了才付那个代价。
 *
 * 刻意不复用 loadContentIndex：那个函数会把每个文件都 readFile + 解析 frontmatter，
 * 拿它做指纹等于每次请求都读一遍全部笔记，正是这里要避免的事。
 */
export async function noteFingerprint(): Promise<string> {
	const dir = path.join(fileURLToPath(root), 'src', 'content', 'notes');
	let names: string[];
	try {
		names = (await readdir(dir)).filter((n) => /\.(md|mdx)$/i.test(n));
	} catch {
		return SYNC_VERSION;
	}
	names.sort();
	const parts = await Promise.all(
		names.map(async (n) => {
			try {
				const s = await stat(path.join(dir, n));
				return `${n}:${s.mtimeMs}:${s.size}`;
			} catch {
				return `${n}:?`;
			}
		}),
	);
	return [SYNC_VERSION, ...parts].join('|');
}

// 围栏开头：最多 3 个前导空格 + 至少 3 个 ` 或 ~
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * 按 `### ` 切题，**围栏感知**：代码块内部一行以 `### ` 开头的话，
 * 朴素 split 会把答案从中间劈开（processes 里已经有 2 个代码块，
 * 现在恰好没踩到，但不该赌这个）。
 *
 * 导出是给「粘贴 Markdown 批量导入」用的（quiz-admin-import.ts）：那份文本
 * 和笔记正文是同一种写法，所以直接用同一个切分器，不另写一套解析——
 * 两套解析迟早会在围栏这种细节上分叉。
 */
export function splitQuestions(body: string): { question: string; answer: string }[] {
	const out: { question: string; answer: string }[] = [];
	let fence: string | null = null; // 开启中的围栏标记
	let question: string | null = null;
	let lines: string[] = [];

	const flush = () => {
		if (question !== null) out.push({ question, answer: lines.join('\n').trim() });
		question = null;
		lines = [];
	};

	for (const line of body.split('\n')) {
		const m = line.match(FENCE);
		if (fence !== null) {
			// 关闭要同类字符且不短于开启（CommonMark 的规矩）
			if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
		} else if (m) {
			fence = m[1];
		} else if (line.startsWith('### ')) {
			flush();
			question = line.slice(4).trim();
			continue; // 标题行本身不是答案
		} else if (line.startsWith('## ') || line.startsWith('# ')) {
			flush();
			continue; // 到下一个大节，这一题结束了
		}
		// 围栏的开/闭行也要进答案，否则渲染出来的代码块少一层围栏
		if (question !== null) lines.push(line);
	}
	flush();
	return out;
}

/**
 * 把粘贴文本里 `++ 标题` 那种写法改写成 `### 标题`。
 *
 * **为什么不直接在 splitQuestions 里加一个分支：** 那个函数同时是 extractQuestions
 * 的切分器，改它等于改**笔记的提取规则**（也就是 SYNC_VERSION 那一套：得 +1、
 * 得触发一次全量重同步）。为了一个粘贴习惯去动派生逻辑不划算。
 * 这里只做纯文本替换，切分仍然只有 splitQuestions 一套。
 *
 * 认两种写法：`++标题` / `+标题`（站里手写笔记的习惯）和 `##`/`#`
 * 交给 splitQuestions 原本的规则。手写的那些：
 *
 * ```
 * ++标题          算      ++ 后面可以不跟空格
 * ++ 标题         算
 * +标题           算      单个 + 后面**没有**空格，是手写习惯
 * + 标题          不算    这是 Markdown 的无序列表项
 * ++              不算    后面得跟点东西，否则粘一段 diff 就满地是题
 * ```
 *
 * **围栏感知**：代码块里以 `++` 开头的行是内容（`++i` 这种），不能当标题。
 * 围栏状态机和 splitQuestions 是同一套（FENCE + CommonMark 的同类字符、不短于开启）。
 */
export function normalizePastedHeadings(body: string): string {
	let fence: string | null = null;
	return body
		.split('\n')
		.map((line) => {
			const m = line.match(FENCE);
			if (fence !== null) {
				// 关闭要同类字符且不短于开启——这一行本身还是围栏，保持原样
				if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
				return line;
			}
			if (m) {
				fence = m[1];
				return line;
			}
			const h = line.match(/^ {0,3}(\++)(.*)$/);
			if (!h) return line;
			const title = h[2].trim();
			// `++` / `+++` 单独一行：后面没跟东西，不是标题
			if (!title) return line;
			// 单个 `+` 后面带空格的放行：那是 Markdown 的无序列表（`+ 项目`），不是手写标题
			if (h[1].length === 1 && /^[ \t]/.test(h[2])) return line;
			return `### ${title}`;
		})
		.join('\n');
}

/**
 * 答案里还有没有实质内容。
 *
 * 把引用行（`> **待补充**`）整行去掉再看——三篇里有 8 道题的答案就只剩这么一行提示。
 * 这些题照样入库（补完笔记就能刷），但 ready = 0，抽题时被挡掉。
 *
 * 导出是给导入/改答案那侧用的：`ready` 这一列的语义**只有这一个函数说了算**，
 * 别在 quiz-db.ts 里再手写一遍「答案是不是空的」，两份判据早晚会不一致。
 */
export function substantial(answer: string): boolean {
	return answer
		.split('\n')
		.some((line) => line.trim() !== '' && !line.trimStart().startsWith('>'));
}

/**
 * 把整篇渲染一遍，按文档顺序取出所有 `<h3 id="…">` 的锚点。
 *
 * 为什么是「渲染整篇」而不是自己算 slug：heading 的 id 是 github-slugger 生成的
 * （中文保留、标点去掉、空格转 -、重名还要加 -1/-2 后缀），自己复刻那份规则迟早漂。
 * 这里用的渲染器和笔记页**完全是同一个**（renderMarkdownBody → 同一个 markdown 配置），
 * 所以拿到的 id 和服务端真实吐出的 anchor 逐字节一致。代价是同步时多渲染三遍，
 * 而同步被指纹挡着，平时根本不跑。
 */
async function headingAnchors(body: string, abs: string): Promise<string[]> {
	const html = await renderMarkdownBody(body, pathToFileURL(abs));
	return [...html.matchAll(/<h3 id="([^"]*)"/g)].map((m) => m[1]);
}

/**
 * 扫全部笔记，拆出所有题。
 *
 * 一篇坏文件不该毁掉整个题库：读不动就跳过这一篇，frontmatter 缺字段就用兜底值。
 */
export async function extractQuestions(): Promise<QuizQuestion[]> {
	const notes = await loadContentIndex('notes');
	const out: QuizQuestion[] = [];

	for (const note of notes) {
		const abs = path.resolve(fileURLToPath(root), note.filePath);
		let raw: string;
		try {
			raw = await readFile(abs, 'utf8');
		} catch {
			continue;
		}

		// loadContentIndex 只给 frontmatter，正文得自己再读一次（上面那次读的就是全文，
		// 这里只是把它解析成 body）。两者都读同一个文件，不存在口径不一致。
		const body = parseFrontmatter(raw).content;
		const pairs = splitQuestions(body);
		if (!pairs.length) continue;

		const subject = String(note.data.category || KIND_DEFAULT);
		const kind = KIND_BY_NOTE[note.id] ?? KIND_DEFAULT;
		const noteTitle = String(note.data.title || note.id);

		// 题数必须等于渲染出来的 h3 个数——对不上就说明正文结构变了（比如 ### 里混进了
		// 别的东西、或者围栏判断失手），这时**整篇的锚点置空**：宁可回链退化成笔记首页，
		// 也不能把锚点错配到别的题上。不中断同步，题库本身还是可用的。
		let anchors: string[] | null = null;
		try {
			const got = await headingAnchors(body, abs);
			if (got.length === pairs.length) {
				anchors = got;
			} else {
				console.warn(
					`[quiz] ${note.id}: 取到 ${got.length} 个 h3 锚点，但有 ${pairs.length} 道题，本篇锚点已置空`,
				);
			}
		} catch (err) {
			console.warn(`[quiz] ${note.id}: 锚点提取失败，本篇锚点置空 — ${(err as Error).message}`);
		}

		// 同一篇里题干重复时追加序号。当前三篇实测无重复，但 id 是主键，必须唯一——
		// 宁可让第二条另起一行计数，也不能让两条互相覆盖。
		const seen = new Map<string, number>();
		pairs.forEach((pair, i) => {
			const base = `${note.id}::${pair.question}`;
			const n = (seen.get(base) ?? 0) + 1;
			seen.set(base, n);
			out.push({
				id: n === 1 ? base : `${base}::${n}`,
				noteId: note.id,
				noteTitle,
				subject,
				kind,
				ordinal: i,
				anchor: anchors ? anchors[i] : null,
				question: pair.question,
				answer: pair.answer,
				ready: substantial(pair.answer) ? 1 : 0,
			});
		});
	}

	return out;
}
