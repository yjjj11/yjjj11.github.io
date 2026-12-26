import { extractQuestions, noteFingerprint, substantial } from './quiz-extract';
import { openDataDb, type Db } from './sqlite';

// 题库的唯一一份可变状态。题目/答案是从笔记同步出来的**派生物**，
// 只有 times / correct 这两个计数器是这里独有的、丢了补不回来的东西。
//
// 2026-09-24 起多了**手工导入的题**（管理界面里单条/批量粘进去的）和我**自己填的答案**。
// 它们和派生数据同住一张表，靠 `origin` 区分：
//   origin = 'note'   —— 笔记派生，每次同步会被重新覆盖/删除
//   origin = 'manual' —— 我导入的，同步**碰都不碰**
// `manual_answer` 非 NULL 表示「这题的答案我填过」，它永远压过 `answer`。
// 下面三处 DELETE 和 UPSERT 的 SET 都围着这条语义转，改之前先看清楚。
//
// `chapter`（章节）也是**我维护的**那一类：笔记里只有 `##` 小节，和课程章节只是「大体对得上」，
// 而且手工导入的题根本不在任何笔记里。所以它既不从笔记派生、也不许同步覆盖，
// 默认值是「未分类」，分类的存档在 scripts/quiz-chapters.mjs。
//
// 用 node:sqlite（内置模块，零新依赖）。为什么不是 JSON 文件：
// 计数器是「每答一次就改一行」的写密集数据，而站点是公网 SSR，多个人同时点会发生
// 读-改-写竞态，丢更新。SQLite 原生解决这个。
//
// 开库这件事整块挪到 ./sqlite.ts 了（那边还有一份 site.db 要用）。
// 库里放哪个文件、为什么是 data/、为什么必须懒加载——那些说明都跟着过去了。

/** 库文件放 data/，理由见 sqlite.ts 的 resolveDataDir */
const DB_NAME = 'quiz.db';

// 注意 SET 里**绝不出现** times / correct / manual_answer / origin / chapter：
// 同步是把**笔记**的内容盖进库里，不能让「笔记改了一个字」把刷题记录清零，
// 也不能让它把手填的答案和导入的题抹掉。这是这个模块最容易写错的一行。
//
// chapter 甚至连 INSERT 的列里都没有：新题（笔记里新加的、或者手工导入的）靠列默认值
// 落成「未分类」，已经分好的题则原样留着。笔记改一个字把一章的分类冲掉，
// 是这次加章节时最该防的回归——scripts/test-auth.mjs 的 §7e 就盯着它。
//
// ready 那一格是唯一的例外，而且必须用 CASE：笔记里那 8 道题的答案正文就是
// `> **待补充**`，同步会把 ready 重新算成 0。要是直接 `ready = excluded.ready`，
// 「我填了答案 → 笔记动了一下 → 又变回待补充」——填了等于白填。
const UPSERT = `
	INSERT INTO questions (id, note_id, note_title, subject, kind, ordinal, anchor, question, answer, ready)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(id) DO UPDATE SET
		note_id    = excluded.note_id,
		note_title = excluded.note_title,
		subject    = excluded.subject,
		kind       = excluded.kind,
		ordinal    = excluded.ordinal,
		anchor     = excluded.anchor,
		question   = excluded.question,
		answer     = excluded.answer,
		ready      = CASE WHEN questions.manual_answer IS NOT NULL THEN 1 ELSE excluded.ready END
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS questions (
	id            TEXT PRIMARY KEY,
	note_id       TEXT NOT NULL,
	note_title    TEXT NOT NULL,
	subject       TEXT NOT NULL,
	kind          TEXT NOT NULL,
	ordinal       INTEGER NOT NULL,
	anchor        TEXT,
	question      TEXT NOT NULL,
	answer        TEXT NOT NULL,
	ready         INTEGER NOT NULL,
	times         INTEGER NOT NULL DEFAULT 0,
	correct       INTEGER NOT NULL DEFAULT 0,
	origin        TEXT NOT NULL DEFAULT 'note',
	manual_answer TEXT,
	chapter       TEXT NOT NULL DEFAULT '未分类'
);
-- 索引里**没有** chapter：88 行的表全表扫也是微秒级，而为已经存在的库改索引
-- 得在 migrate() 里 DROP + CREATE，不值这个复杂度。别以为是漏了。
CREATE INDEX IF NOT EXISTS idx_draw ON questions(ready, subject, kind);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/** 导入的题统一用这个前缀，保证永远撞不上派生的 `<笔记文件名>::<题干>` */
export const MANUAL_PREFIX = 'manual::';

/** 一条题是属于笔记派生的，还是我在管理界面里导入的 */
export type Origin = 'note' | 'manual';

export interface QuizRow {
	id: string;
	note_id: string;
	note_title: string;
	subject: string;
	kind: string;
	ordinal: number;
	anchor: string | null;
	question: string;
	answer: string;
	ready: number;
	times: number;
	correct: number;
	origin: Origin;
	/** 我自己填的答案；NULL = 没填过，用 answer */
	manual_answer: string | null;
	/** 课程章节。**人工维护**，不是笔记派生——默认「未分类」 */
	chapter: string;
}

/**
 * 这道题的答案文本。
 *
 * **全站读答案只有这一个口径**：`manual_answer` 非空就压过笔记原文。
 * 想让「手填的优先」失效，改这里一处即可；散成两处迟早有一处忘改。
 */
export const answerOf = (row: QuizRow): string => row.manual_answer ?? row.answer;

export interface Stats {
	total: number;
	ready: number;
	seen: number;
	attempts: number;
	correct: number;
}

export interface Facet {
	name: string;
	total: number;
	ready: number;
}

async function getDb(): Promise<Db> {
	const handle = await openDataDb(DB_NAME, SCHEMA);
	migrate(handle);
	return handle;
}

/**
 * 给**已经存在**的库补新列。
 *
 * 为什么需要它：`openDataDb` 只跑一遍 SCHEMA，而那里全是 `CREATE TABLE IF NOT EXISTS`——
 * 对一个已经建好的 questions 表，改 SCHEMA 字符串里的列定义**什么都不会发生**。
 * 线上那个 data/quiz.db 里已经有 55 道题和刷题记录了，不能推倒重建，只能 ALTER。
 *
 * 幂等，而且每次都跑：一次 PRAGMA 是本地读，比记一个「迁移过了」的标志位便宜，
 * 也免了「标志位记着、列却没了」这种自相矛盾的状态。
 * 刻意**不放进 sqlite.ts**：那是两个库共用的开库口，迁移是每个库自己的事。
 */
function migrate(handle: Db): void {
	const cols = new Set(
		(handle.prepare('PRAGMA table_info(questions)').all() as { name: string }[]).map((c) => c.name),
	);
	// 老行一律算笔记派生的——加这一列的时候手工导入功能还不存在
	if (!cols.has('origin')) {
		handle.exec("ALTER TABLE questions ADD COLUMN origin TEXT NOT NULL DEFAULT 'note'");
	}
	if (!cols.has('manual_answer')) {
		handle.exec('ALTER TABLE questions ADD COLUMN manual_answer TEXT');
	}
	// 章节。⚠️ **必须 NOT NULL + DEFAULT**：SQLite 的 ADD COLUMN 拒绝「NOT NULL 又没有默认值」，
	// 而 migrate() 是在每次请求的 getDb() 里跑的——这一句要是抛了，整个刷题页当场 500。
	// 默认值取 '未分类' 而不是留 NULL：GROUP BY chapter 才不会喂出一行 name = null，
	// 前端下拉也就不必处理空字符串。老行先落成「未分类」，随后由 scripts/quiz-chapters.mjs 分章。
	if (!cols.has('chapter')) {
		handle.exec("ALTER TABLE questions ADD COLUMN chapter TEXT NOT NULL DEFAULT '未分类'");
	}
}

let syncing: Promise<void> | null = null;

/**
 * 每次请求前调一次：笔记变过就把题库重建，没变就只花一次 readdir + 三个 stat。
 *
 * 为什么不是启动时同步一次就完事：那样「改了笔记要重启服务才能看到新题」。
 *
 * 判据**只有库里那一行指纹**，不在进程内再缓存一份。试过加进程内缓存，结果是
 * 「指纹没变就整个跳过、根本不去看库」——于是库里那行在进程活着的时候永远读不到，
 * 手工改库/排查问题时看到的行为和代码对不上。省下的是一次本地 SELECT，不值。
 */
export function ensureSynced(): Promise<void> {
	// 单飞：并发的 5 个请求共用同一次同步，别让它们同时去重写同一批行
	syncing ??= runSync().finally(() => {
		syncing = null;
	});
	return syncing;
}

async function runSync(): Promise<void> {
	const handle = await getDb();

	const fp = await noteFingerprint();
	const stored = handle.prepare('SELECT v FROM meta WHERE k = ?').get('sync_fingerprint') as
		| { v: string }
		| undefined;
	// 库里记着同一个指纹，说明上次同步就是按这份笔记来的（指纹是同步**之后**才写的，
	// 所以写进去就代表那一整轮成功了），不必重拆。
	if (stored?.v === fp) return;

	const questions = await extractQuestions();

	handle.exec('BEGIN');
	try {
		const upsert = handle.prepare(UPSERT);
		const byNote = new Map<string, string[]>();
		for (const q of questions) {
			upsert.run(
				q.id,
				q.noteId,
				q.noteTitle,
				q.subject,
				q.kind,
				q.ordinal,
				q.anchor,
				q.question,
				q.answer,
				q.ready,
			);
			const ids = byNote.get(q.noteId);
			if (ids) ids.push(q.id);
			else byNote.set(q.noteId, [q.id]);
		}

		// 笔记里已经删掉的题（连带它的计数）也要删掉，否则会一直留在抽题池里。
		//
		// ⚠️ 三条 DELETE **全都要带 `origin = 'note'`**，一个都不能少。
		// 手工导入的题不属于任何笔记，note_id 是个分组名；没有这个限定的话，
		// 第二条（`note_id NOT IN (...)`)会把它们**整批删掉**——表现是
		// 「我导入的题过一阵就没了」，而且只在那篇笔记恰好被改动过之后才发生，
		// 极难复现。同理，笔记全被删空时第一条会把整张表清空。
		// 加了这个限定，手工题就是同步的局外人：不覆盖、不删除，只在管理界面里活。
		const noteIds = [...byNote.keys()];
		if (!noteIds.length) {
			handle.exec("DELETE FROM questions WHERE origin = 'note'");
		} else {
			handle
				.prepare(
					`DELETE FROM questions
					 WHERE origin = 'note' AND note_id NOT IN (${placeholders(noteIds.length)})`,
				)
				.run(...noteIds);
			for (const [noteId, ids] of byNote) {
				if (!ids.length) continue; // 不可能发生（上面只在有题时才建 key），留个说明而已
				handle
					.prepare(
						`DELETE FROM questions
						 WHERE origin = 'note' AND note_id = ? AND id NOT IN (${placeholders(ids.length)})`,
					)
					.run(noteId, ...ids);
			}
		}

		handle
			.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
			.run('sync_fingerprint', fp);
		handle.exec('COMMIT');
	} catch (err) {
		handle.exec('ROLLBACK');
		throw err;
	}
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

// ——— 章节标签的排序键 ———
//
// 排的是**标签里那个序号**，不是名字：光按名字排（字符串逐位比）「第10章」会插在
// 「第1章」和「第2章」之间。机组只有七章看不出来，操作系统那种十几章的书立刻乱套
// （2026-09-25 为加操作系统改的）。
//
// 序号认两种写法，因为两门课的口径本来就不一样：
//   阿拉伯数字：`第2章 数据表示和运算`（机组那七章）
//   汉字数字：  `第一章：操作系统概述`（操作系统那批，2026-09-25 导入的）
//
// 为什么在 TS 里排、不在 SQL 里写 CASE：汉字的「十二 / 二十」得拆十位个位，SQL 里要叠
// 三层 instr/substr，而且第一版就写错过（`第[0-9]*章*` 认不出汉字，得再补一条 GLOB 分支）。
// facets 里的章节一共十来个，排一次的代价是零，可读性差远了。
const CN_DIGITS = '零一二三四五六七八九';

/** 单个汉字数字 → 数字。「零」和不是汉字数字的都算 0。 */
const cnDigit = (ch: string) => Math.max(CN_DIGITS.indexOf(ch), 0);

/** 汉字的 1..99：`七`→7、`十`→10、`十二`→12、`二十`→20、`二十三`→23。 */
function cnNumber(s: string): number {
	const ten = s.indexOf('十');
	if (ten < 0) return cnDigit(s);
	// 「十」在头（十 / 十二）默认就是一个十；「二十」的十在第二位，前面那位是十位
	const tens = ten === 0 ? 1 : cnDigit(s[0]);
	return tens * 10 + (s.length > ten + 1 ? cnDigit(s[ten + 1]) : 0);
}

/**
 * 章节标签的排序键：越小越靠前。
 *
 * 只认 `第<序号>章` 这个形状——所以**新章请沿用「第N章 …」**，汉字（第一章）和
 * 阿拉伯数字（第2章）都行，认得出来就按数字排。认不出的（`未分类`、手工敲的别的叫法，
 * 比如光写「进程管理」）一律排到最后。
 */
function chapterRank(name: string): number {
	const num = /^第(.*?)章/.exec(name)?.[1] ?? '';
	// 「第2章 数据表示和运算」「第10章」——第2章后面跟什么都不管，只取开头那串数字
	const arabic = /^\d+/.exec(num);
	if (arabic) return Number(arabic[0]);
	if (num && /^[一二三四五六七八九十]+$/.test(num)) return cnNumber(num);
	return Number.MAX_SAFE_INTEGER;
}

/**
 * 统计 + 三个筛选下拉的候选项（facets）。
 *
 * ⚠️ **facets 不是全库的，`kinds` / `chapters` 跟着 `subject` 走。**
 * 理由：章节和题型都是**按学科各有一套**的东西——计算机组成原理有「第3章 存储系统」，
 * 操作系统有「第3章 进程管理」，而它们共用同一张 questions 表、同一个 chapter 列。
 * 不做限定的话，学科筛到「操作系统」，下面的章节下拉里还列着机组的七章
 * （2026-09-25 用户指出，为后续加操作系统做准备）。
 *
 * 为什么限定的是 subject、而不是「每个 facet 按其它所有筛选项限定」：
 * 筛选的层级是 **学科 → 章节**，而题型是横着切过去的（一章里有好几种题型）。
 * 所以学科限定题型和章节；`chapter` / `state` **谁都不限定自己**——
 * 一个 facet 把自己筛掉，就永远只剩当前那一个选项了。
 *
 * 这条规则的客户端一半在 quiz.astro：换学科时**清掉题型和章节**（旧学科的取值
 * 在新学科里可能根本不存在，留着会让列表空着）。
 *
 * `subjects` 反过来**永远不带筛选**：它是第一层。拿它去筛「有哪些学科」，
 * 选了一个学科就再也换不回别的了。
 *
 * `stats` 也不带筛选——「待补充 N 题」问的是**整个题库**还剩多少没填。
 */
export async function overview(opts: { subject?: string } = {}): Promise<{
	stats: Stats;
	subjects: Facet[];
	kinds: Facet[];
	chapters: Facet[];
}> {
	const handle = await ready();
	const stats = handle
		.prepare(
			`SELECT COUNT(*) AS total,
			        COALESCE(SUM(ready), 0)     AS ready,
			        COALESCE(SUM(times > 0), 0) AS seen,
			        COALESCE(SUM(times), 0)     AS attempts,
			        COALESCE(SUM(correct), 0)   AS correct
			 FROM questions`,
		)
		.get() as Stats;

	const facet = (col: string, scoped: boolean) => {
		const rows = handle
			.prepare(
				`SELECT ${col} AS name, COUNT(*) AS total, COALESCE(SUM(ready), 0) AS ready
				 FROM questions
				 ${scoped && opts.subject ? 'WHERE subject = ?' : ''}
				 GROUP BY ${col}
				 ORDER BY ${col}`,
			)
			.all(...(scoped && opts.subject ? [opts.subject] : [])) as Facet[];
		// 只有章节要重排——序号不在名字的字典序里（见 chapterRank）。学科和题型按名字排
		// 就够了。排序键相同的（都是认不出的那几种）保持上面 ORDER BY name 的顺序：
		// Array#sort 是稳定的，不必再写一遍名字比较。
		return col === 'chapter' ? rows.sort((a, b) => chapterRank(a.name) - chapterRank(b.name)) : rows;
	};

	return {
		stats,
		subjects: facet('subject', false),
		kinds: facet('kind', true),
		chapters: facet('chapter', true),
	};
}

/**
 * 抽一道题。顺序：
 *   1. 别紧接着重复上一题（除非池子里只剩它）——否则「下一题」有时会原地不动
 *   2. 没刷过的优先
 *   3. 其次错得多的（times - correct 降序）
 *   4. 同权重的随机
 * 第 1 条排在最前是有意的：刚答过的题 times ≥ 1，本来也不会落在第 2 组里，
 * 所以它只会在「全刷完了」之后才真正起作用——那时它把刚答的这道压到队尾。
 */
export async function drawQuestion(opts: {
	subject?: string;
	kind?: string;
	chapter?: string;
	lastId?: string;
}): Promise<QuizRow | null> {
	const handle = await ready();

	// ⚠️ 这里**刻意不筛 `ready = 1`**：没答案的题也要能抽到（用户要的），
	// 抽到之后前端给一个空答案框 + 框外一句「管理员还没有设置答案」。
	// 所以「待补充」不再等于「抽不到」，`#quiz-overview` 那行和「只看没答案」筛选
	// 统计的是同一个 `ready` 列，池子却是全库——这两件事不冲突，别拿 ready 去猜池子大小。
	// 代价：`idx_draw(ready, subject, kind)` 的前导列用不上了（只按 subject/kind 过滤时
	// 索引起不了作用）。88 行的表全表扫是微秒级，不值得为已存在的库 DROP + CREATE 重建索引。
	const where: string[] = [];
	const params: string[] = [];
	if (opts.subject) {
		where.push('subject = ?');
		params.push(opts.subject);
	}
	if (opts.kind) {
		where.push('kind = ?');
		params.push(opts.kind);
	}
	if (opts.chapter) {
		where.push('chapter = ?');
		params.push(opts.chapter);
	}
	// 一个筛选都没传时不能拼出裸 `WHERE `（那是语法错），所以整句按需带上
	const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

	// lastId 缺席时传空串：id 永远非空，所以这一条恒为假，不影响排序，
	// 换来的是 SQL 模板固定、参数永远按位置绑（不用具名参数）。
	const row = handle
		.prepare(
			`SELECT * FROM questions
			 ${clause}
			 ORDER BY (id = ?) ASC, (times = 0) DESC, (times - correct) DESC, RANDOM()
			 LIMIT 1`,
		)
		.get(...params, opts.lastId ?? '');

	return (row as QuizRow | undefined) ?? null;
}

export async function getQuestion(id: string): Promise<QuizRow | null> {
	const handle = await ready();
	const row = handle.prepare('SELECT * FROM questions WHERE id = ?').get(id);
	return (row as QuizRow | undefined) ?? null;
}

/**
 * 记一次作答：会 → times+1、correct+1；不会 → 只 times+1。
 * 返回 null 表示库里没有这道题（前端塞了个不存在的 id）。
 */
export async function recordAnswer(
	id: string,
	knew: boolean,
): Promise<{ row: QuizRow; stats: Stats } | null> {
	const handle = await ready();

	const res = handle
		.prepare('UPDATE questions SET times = times + 1, correct = correct + ? WHERE id = ?')
		.run(knew ? 1 : 0, id);
	if (!res.changes) return null;

	const row = handle.prepare('SELECT * FROM questions WHERE id = ?').get(id) as QuizRow;
	// 只要 stats——它**不受筛选影响**（整个题库的账），所以不用传 subject。
	const stats = (await overview()).stats;
	return { row, stats };
}

/** 先保证同步过再读，避免「刚改完笔记，抽到的还是旧题」 */
async function ready(): Promise<Db> {
	await ensureSynced();
	return getDb();
}

// ————————————————————————————————————————————————————————————————
// 以下都是管理界面（登录后才有）用的。
//
// 和上面那些公开函数的关键区别：这些会**写**题库。守卫在路由层
// （middleware.ts 的 GUARDED_QUIZ + 每个路由内部的 requireAdmin），
// 这里只管数据，不做鉴权判断。
// ————————————————————————————————————————————————————————————————

/** 总览列表里一行。**不截断答案**——编辑器要拿它预填 textarea，截了就等着把答案存坏。 */
export interface AdminRow {
	id: string;
	subject: string;
	kind: string;
	chapter: string;
	question: string;
	note_title: string;
	/**
	 * 1 = 这题**有答案**（自己填的也算）。
	 * ⚠️ 它**不再是**「可刷」的意思：2026-09-25 起没答案的题也抽得到
	 * （见 drawQuestion 里的说明），所以这一列现在只表示「答完能不能看到东西」。
	 */
	ready: number;
	origin: Origin;
	/** 1 = 这个答案是我自己填的，不是笔记原文 */
	mine: number;
	/** 笔记原文（manual 的题就是导入时粘进来的那段） */
	answer: string;
	/** 我填的答案；没填过是 null */
	manual_answer: string | null;
}

export type AnswerState = 'all' | 'unanswered' | 'answered';

/**
 * 总览界面列题（对所有人开放，见 src/server/quiz-list.ts）。筛选口径刻意和侧边栏
 * 那几个下拉一致（同一个 subject / kind / chapter 列），
 * 所以「学科 + 题型 + 章节 + 答案状态」四个条件能自由组合。
 *
 * `state` 直接映射到 `ready`：unanswered = ready 0、answered = ready 1。
 * 这就是「一键筛出没填入答案的题」——不需要第二列来记这件事，理由见文件头。
 */
export async function listQuestions(opts: {
	subject?: string;
	kind?: string;
	chapter?: string;
	state?: AnswerState;
	limit: number;
	offset: number;
}): Promise<{ rows: AdminRow[]; total: number }> {
	const handle = await ready();

	const where: string[] = [];
	const params: string[] = [];
	if (opts.subject) {
		where.push('subject = ?');
		params.push(opts.subject);
	}
	if (opts.kind) {
		where.push('kind = ?');
		params.push(opts.kind);
	}
	if (opts.chapter) {
		where.push('chapter = ?');
		params.push(opts.chapter);
	}
	if (opts.state === 'unanswered') where.push('ready = 0');
	else if (opts.state === 'answered') where.push('ready = 1');
	const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

	const total = (
		handle.prepare(`SELECT COUNT(*) AS n FROM questions ${clause}`).get(...params) as { n: number }
	).n;

	// 没答案的排最前：这个界面的主要用途就是「把待补充的清掉」。
	// 同 ready 内按 学科/题型/顺序 排，翻页时顺序稳定（不能靠 RANDOM，那样会漏行/重行）。
	const rows = handle
		.prepare(
			`SELECT id, subject, kind, chapter, question, note_title, ready, origin,
			        (manual_answer IS NOT NULL) AS mine,
			        answer, manual_answer
			 FROM questions ${clause}
			 ORDER BY ready ASC, subject, kind, ordinal, question
			 LIMIT ? OFFSET ?`,
		)
		.all(...params, opts.limit, opts.offset) as AdminRow[];

	return { rows, total };
}

/** 存我填的答案。存完这题就是「已填」那一档了（ready = 1），刷题时抽得到。 */
export async function saveManualAnswer(id: string, answer: string): Promise<boolean> {
	const handle = await ready();
	const res = handle
		.prepare('UPDATE questions SET manual_answer = ?, ready = 1 WHERE id = ?')
		.run(answer, id);
	return !!res.changes;
}

/**
 * 给一道题定章节。
 *
 * **对两种 origin 都有效**：章节是人工维度，笔记派生的题同样要能分类
 * （回填脚本跑完之后，新加进笔记的题就是落成「未分类」，等在这里被归章）。
 * 不校验内容，只管写——校验在路由层（和别的写接口一个分工）。
 */
export async function setChapter(id: string, chapter: string): Promise<boolean> {
	const handle = await ready();
	const res = handle.prepare('UPDATE questions SET chapter = ? WHERE id = ?').run(chapter, id);
	return !!res.changes;
}

/**
 * 撤销我填的答案，退回笔记原文（或者，导入的题退回「待补充」）。
 *
 * `ready` 必须**在这里**重算，不能指望「下次同步会纠正」：同步被指纹挡着，
 * 笔记没动的时候它根本不跑，那样撤销完这题会一直留在「已填」里刷得到。
 */
export async function revertManualAnswer(id: string): Promise<boolean> {
	const handle = await ready();
	const row = handle.prepare('SELECT answer FROM questions WHERE id = ?').get(id) as
		| { answer: string }
		| undefined;
	if (!row) return false;
	handle
		.prepare('UPDATE questions SET manual_answer = NULL, ready = ? WHERE id = ?')
		.run(substantial(row.answer) ? 1 : 0, id);
	return true;
}

/**
 * 导入题目。`items` 已经切好了（单条是一条，批量是粘的 Markdown 切出来的）。
 *
 * 走 upsert 而不是裸 INSERT：同一段 Markdown 粘两遍**不会**产生重复行，
 * 第二遍只是把题干/答案刷新成粘贴里的那份。
 * `ready` 用和同步同一个 CASE，所以重复导入不会把我填过的答案打回待补充。
 *
 * `chapter` 跟 subject / kind 一样，重粘会刷新成表单里选的那一份——
 * 表单里那个章节框是必填的，所以不会出现「重粘一次把章抹掉」这种事。
 */
export async function importQuestions(opts: {
	subject: string;
	kind: string;
	chapter: string;
	group: string;
	items: { question: string; answer: string }[];
}): Promise<number> {
	if (!opts.items.length) return 0;

	const handle = await ready();
	const stmt = handle.prepare(`
		INSERT INTO questions
			(id, note_id, note_title, subject, kind, chapter, ordinal, anchor, question, answer, ready, origin)
		VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'manual')
		ON CONFLICT(id) DO UPDATE SET
			note_id    = excluded.note_id,
			note_title = excluded.note_title,
			subject    = excluded.subject,
			kind       = excluded.kind,
			chapter    = excluded.chapter,
			ordinal    = excluded.ordinal,
			question   = excluded.question,
			answer     = excluded.answer,
			ready      = CASE WHEN questions.manual_answer IS NOT NULL THEN 1 ELSE excluded.ready END
	`);

	handle.exec('BEGIN');
	try {
		opts.items.forEach((item, i) => {
			stmt.run(
				// 和派生 id 同一个形状，但多一层 manual:: 前缀，永远不会撞上笔记派生的行
				`${MANUAL_PREFIX}${opts.group}::${item.question}`,
				opts.group,
				opts.group,
				opts.subject,
				opts.kind,
				opts.chapter,
				i,
				item.question,
				item.answer,
				substantial(item.answer) ? 1 : 0,
			);
		});
		handle.exec('COMMIT');
	} catch (err) {
		handle.exec('ROLLBACK');
		throw err;
	}
	return opts.items.length;
}

/**
 * 删掉一道**导入的**题。
 *
 * 派生的题直接拒绝：删了下次同步又回来，给一个「删掉了」的错觉比不给这个功能更糟。
 * 要让它消失得去改笔记。
 */
export async function deleteQuestion(id: string): Promise<'ok' | 'not-found' | 'derived'> {
	const handle = await ready();
	const row = handle.prepare('SELECT origin FROM questions WHERE id = ?').get(id) as
		| { origin: Origin }
		| undefined;
	if (!row) return 'not-found';
	if (row.origin !== 'manual') return 'derived';
	handle.prepare('DELETE FROM questions WHERE id = ?').run(id);
	return 'ok';
}
