// 刷题页布局与交互的真跑验证。
//
// 拿**构建产物** dist/client/quiz/index.html 喂给 jsdom，桩掉 fetch，然后真的去点。
// 为什么不用源码：内联脚本（is:inline）不经过打包器，只有产物里那份才是浏览器实际执行的。
//
// 需要先 `npm run build`（要那份产物）。跑：npm run test
//
// 已知局限：jsdom 没有排版引擎，offsetHeight 恒为 0。
// 所以这里能验「元素在不在、在谁里面、顺序对不对、状态切得对不对」，**验不了**像素。

import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const PAGE = new URL('../dist/client/quiz/index.html', import.meta.url);

if (!fs.existsSync(PAGE)) {
	console.error('✗ 找不到 ' + PAGE.pathname);
	console.error('  先跑一次 `npm run build`，这个脚本验的是构建产物而不是源码。');
	process.exit(1);
}

const HTML = fs.readFileSync(PAGE, 'utf8');

// 这一页自己的那份 CSS（页面 scoped 样式 + 那个 is:global 块）。
// 它在 dist/client/_astro/quiz.<hash>.css 里，不内联——所以要从 <link> 里找出来。
const CSS_HREF = (HTML.match(/<link rel="stylesheet" href="(\/_astro\/quiz\.[^"]+\.css)"/) || [])[1];
const CSS = CSS_HREF ? fs.readFileSync(new URL('../dist/client' + CSS_HREF, import.meta.url), 'utf8') : '';

// 产物 CSS 的朴素解析：把每条规则拆成 { 选择器数组, 声明体 }。声明体去掉所有空白，
// 所以查值的时候要按 `flex-end` / `space-3` 这种**无空格**写法比。
// 定义放在最上面——好几个小节（§2 的卡片网格、§14b 的悬浮层）都要用它。
const cssRules = [...CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
	sel: m[1].trim().split(',').map((s) => s.trim()),
	body: m[2].replace(/\s+/g, ''),
}));
/** 取第一条匹配得上的规则里某个属性的值；取不到返回 null */
const declOf = (selector, prop) => {
	for (const r of cssRules) {
		if (!r.sel.some((s) => s.includes(selector))) continue;
		const m = r.body.match(new RegExp('(?:^|;)' + prop + ':([^;]+)'));
		if (m) return m[1];
	}
	return null;
};

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
	if (cond) {
		pass++;
		console.log('  ✓ ' + name);
	} else {
		fail++;
		console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
	}
}

const STATS = { total: 55, ready: 47, seen: 3, attempts: 5, correct: 4 };
const Q1 = {
	id: 'note::第一题',
	subject: '计算机组成原理',
	kind: '流程模拟',
	chapter: '第3章 存储系统',
	html: '<p>第一题的题干</p>',
	source: { id: 'note', title: '笔记一', url: '/notes/note/#a' },
};
const Q2 = {
	id: 'note::第二题',
	subject: '计算机组成原理',
	kind: '辨析对比',
	chapter: '第5章 中央处理器',
	html: '<p>第二题的题干</p>',
	source: { id: 'note', title: '笔记一', url: '/notes/note/#b' },
};

// 手工导入的题：note_id 是分组名，「出处」那一行没有对应笔记，
// sourceOf 对它返回 url: null，页面必须把整行藏掉——
// 不能只把 href 置空，因为 a.href = null 会变成字面量 "null" 这个相对地址。
const Q3 = {
	id: 'manual::手动导入::第三题',
	subject: '操作系统',
	kind: '简答',
	chapter: '第7章 IO',
	html: '<p>第三题的题干</p>',
	source: { id: '手动导入', title: '手动导入', url: null },
};

// facet 是「一章两项」这种形状的最小样本：name + total + ready。
// 顺序按 name 排（带上「第N章」前缀就是为了这个）——页面**不重排**，直接用服务的顺序。
const CHAPTERS = [
	{ name: '第2章 数据表示和运算', total: 14, ready: 11 },
	{ name: '第3章 存储系统', total: 23, ready: 12 },
];

// ok / status 是必须的：总览那几条走的是页面的 adminFetch，
// 它会先看 r.ok 再决定要不要把结果交给回调。少了这两个字段，
// 桩返回的响应会被当成失败静默丢掉，列表就永远是空的。
const resp = (obj, status = 200) => ({
	ok: status < 400,
	status,
	json: () => Promise.resolve(obj),
});

// 总览列表的两行（§12b 里未登录访客点开的那两条）：
// 一条有答案、一条**没答案**（ready = 0，产品要求它也能出现在总览里，
// 点开是空框 + 框外一句提示）。
// ⚠️ 第一条 mine = 1：它是「我自己填的」，而未登录访客读到的应该是「有答案」
// ——「我填的」是管理员视角，对访客说不通。
const ANON_ROWS = [
	{
		id: 'note::有答案的题',
		subject: '计算机组成原理',
		kind: '流程模拟',
		chapter: '第3章 存储系统',
		question: '这是一道有答案的题',
		note_title: '笔记一',
		ready: 1,
		origin: 'note',
		mine: 1,
		answer: '笔记里写的答案',
		manual_answer: '我自己填的答案',
	},
	{
		id: 'manual::手动导入::没答案的题',
		subject: '操作系统',
		kind: '简答',
		chapter: '第7章 IO',
		question: '这是一道没答案的题',
		note_title: '手动导入',
		ready: 0,
		origin: 'manual',
		mine: 0,
		answer: '',
		manual_answer: null,
	},
];

// /api/quiz/item 的回答。有答案的给渲染好的 HTML，没答案的 answerHtml 是空串
// （服务端刻意不发那个 `> **待补充**` 占位符的渲染结果）。
const ITEMS = {
	'note::有答案的题': {
		ready: 1,
		answerHtml: '<p>渲染好的答案</p>',
		source: { id: 'note', title: '笔记一', url: '/notes/note/#a' },
	},
	'manual::手动导入::没答案的题': {
		ready: 0,
		answerHtml: '',
		source: { id: '手动导入', title: '手动导入', url: null },
	},
};

let nextQueue = [Q1, Q2];
let mode = 'normal';
// 作答返回的出处，默认是笔记派生的那种
let answerSource = { id: 'note', title: '笔记一', url: '/notes/note/#a' };
// 作答返回的 ready，默认「有答案」。§12c 会切成 0。
let answerReady = 1;
const calls = [];

const dom = new JSDOM(HTML, {
	runScripts: 'dangerously',
	url: 'http://localhost/quiz/',
	beforeParse(window) {
		window.fetch = (url, opts) => {
			const body = opts && opts.body ? JSON.parse(opts.body) : null;
			calls.push({ url, body });
			// 页面开头的登录态探测。这一份 DOM 模拟**未登录**的访客：
			// /quiz/ 是预渲染页，服务端渲染不出登录态，这个开关只能客户端问。
			if (url === '/api/auth/me') {
				return Promise.resolve(resp({ authed: false, name: null }));
			}
			if (url === '/api/quiz/next') {
				if (mode === 'empty') {
					return Promise.resolve(
						resp({ question: null, stats: STATS, subjects: [], kinds: [], chapters: [] }),
					);
				}
				return Promise.resolve(
					resp({
						question: nextQueue.shift() ?? null,
						stats: STATS,
						subjects: [{ name: '计算机组成原理', total: 55, ready: 47 }],
						kinds: [{ name: '流程模拟', total: 23, ready: 20 }],
						chapters: CHAPTERS,
					}),
				);
			}
			if (url === '/api/quiz/answer') {
				return Promise.resolve(
					resp({
						ok: true,
						id: body.id,
						knew: body.knew,
						// 这一版桩默认回「有答案」。§12c 会临时把它切成「没答案」，
						// 验「框露出来但是空的 + 框外提示」那一条路。
						ready: answerReady,
						answerHtml: answerReady ? '<p>这是答案</p>' : '',
						source: answerSource,
						item: { times: 1, correct: body.knew ? 1 : 0 },
						stats: STATS,
					}),
				);
			}
			// 总览是**公开**的（2026-09-25），未登录访客也会打这两条。
			if (url.startsWith('/api/quiz/list')) {
				return Promise.resolve(
					resp({
						ok: true,
						rows: ANON_ROWS,
						total: ANON_ROWS.length,
						offset: 0,
						limit: 50,
						stats: STATS,
						subjects: [{ name: '计算机组成原理', total: 55, ready: 47 }],
						kinds: [{ name: '流程模拟', total: 23, ready: 20 }],
						chapters: CHAPTERS,
					}),
				);
			}
			if (url === '/api/quiz/item') {
				const it = ITEMS[body.id];
				return Promise.resolve(
					it ? resp({ ok: true, id: body.id, ...it }) : resp({ error: '没有这道题' }, 404),
				);
			}
			return Promise.reject(new Error('没预料到的请求: ' + url));
		};
	},
});

const { window } = dom;
const doc = window.document;

const tick = () => new Promise((r) => setTimeout(r, 0));
const $ = (id) => doc.getElementById(id);

const card = $('quiz-card');
const know = $('quiz-know');
const dont = $('quiz-dont');
const next = $('quiz-next');
const answer = $('quiz-answer');
const note = $('quiz-note');

console.log('\n=== 0. hidden 属性真的能藏住东西（全页所有开关的地基） ===');
// 背景：浏览器内置的 `[hidden] { display: none }` 优先级**最低**，作者样式里任何一句
// display（.quiz-admin / .quiz-admin-panel / .quiz-overlay / .quiz-modal 全是 flex）
// 都能把它盖掉——hidden 属性设上了、元素照样显示。
// 2026-09-24 真实踩过：未登录访客在刷题页上看见了导入表单和答案编辑器。
//
// ⚠️ 这一节**故意不是**行为测试。jsdom 把 [hidden] 当成盖过作者样式的规则来解析
// （和真浏览器相反），所以在 jsdom 里 getComputedStyle 永远返回 none，是个假绿。
// 只能从产物 CSS 里断言那条兜底规则确实在、且确实匹配每一个带 hidden 的节点。
ok('找到了这一页的 CSS', !!CSS_HREF, String(CSS_HREF));
const guardRules = [...CSS.matchAll(/([^{}]*\[hidden\][^{}]*)\{([^}]*)\}/g)]
	.map((m) => ({ sel: m[1].trim(), body: m[2].replace(/\s+/g, '') }))
	.filter((r) => r.body.includes('display:none') && r.body.includes('!important'));
ok('有 [hidden] 的兜底规则（display:none + !important）', guardRules.length > 0, JSON.stringify(CSS.match(/[^{}]*\[hidden\][^{}]*\{[^}]*\}/g)));

// 把每个「靠 hidden 开关」的节点都过一遍：兜底规则必须真的匹配到它。
// 用 el.matches(选择器) 而不是手写正则匹配选择器——那是 jsdom 的选择器引擎，可信。
// ⚠️ 表里每个节点都**必须初始带 hidden**，常驻可见的塞进来会当场红。
// 所以 #quiz-admin（刷题 / 总览 那个块）**不在**表里了——自 2026-09-25 起它对所有人可见。
const HIDEABLE = [
	['刷题卡片', 'quiz-card'],
	['答案筛选', 'quiz-state-wrap'],
	['导入按钮', 'quiz-import-open'],
	['管理面板', 'quiz-admin-panel'],
	['导入悬浮层', 'quiz-import-overlay'],
	['改答案悬浮层', 'quiz-edit-overlay'],
	['答案区', 'quiz-answer'],
	['下一题按钮', 'quiz-next'],
	['批量导入那块', 'quiz-import-bulk'],
	['撤销按钮', 'quiz-edit-revert'],
	['删除按钮', 'quiz-edit-delete'],
	['加载更多', 'quiz-admin-more'],
	['提示行', 'quiz-note'],
	// 2026-09-25 新增的三个抓手（总览对所有人开放 + 没答案的题也能出现）
	['卡片里「还没设置答案」那句', 'quiz-empty-note'],
	['浮层里「还没设置答案」那句', 'quiz-item-empty'],
	['浮层里「看」那一态', 'quiz-item-view'],
	['浮层里的出处行', 'quiz-item-source-wrap'],
	['「修改答案」按钮（只有登录后出现）', 'quiz-edit-toggle'],
	['浮层里的编辑器（默认收着，点「修改答案」才开）', 'quiz-edit-form'],
];
const unprotected = [];
for (const [name, id] of HIDEABLE) {
	const el = $(id);
	if (!el) {
		unprotected.push(name + '(不存在)');
		continue;
	}
	if (!el.hasAttribute('hidden')) {
		unprotected.push(name + '(初始没有 hidden)');
		continue;
	}
	const covered = guardRules.some((r) => {
		try {
			return el.matches(r.sel);
		} catch {
			return false;
		}
	});
	if (!covered) unprotected.push(name);
}
ok(
	'每一个可隐藏节点都被兜底规则罩住',
	unprotected.length === 0,
	'没被罩住的：' + unprotected.join('、'),
);

console.log('\n=== 1. 回滚到位：底部常驻栏必须彻底不存在 ===');
ok('没有 #quiz-bar 这个元素', $('quiz-bar') === null);
ok('产物里一个字都不剩', !HTML.includes('quiz-bar'), '仍含 "quiz-bar"');
ok('没有残留的 --quiz-bar-h 变量', !HTML.includes('--quiz-bar-h'));
ok('没有残留的 syncBarSpace', !HTML.includes('syncBarSpace'));

console.log('\n=== 2. 按钮回到卡片里面，且排在答案区**之前** ===');
const actions = doc.querySelector('.quiz-actions');
ok('.quiz-actions 存在', actions !== null);
ok('会/不会 在 .quiz-actions 里', actions.contains(know) && actions.contains(dont));
ok('下一题 也在', actions.contains(next));
ok('按钮整体在 .quiz-card 内部', card.contains(actions));
ok('按钮在答案区之前（顺序没被打乱）', !!(actions.compareDocumentPosition(answer) & 4), '不在 answer 前面');
// 按钮的**位置**（卡片右下角）只能从产物 CSS 里验：卡片是普通块级流，
// 「题干 → 按钮」的顺序就是 DOM 顺序（题干在前、按钮在后、答案在最后），
// 高度由 .quiz-question 的 min-height 撑，按钮靠 justify-content: flex-end 贴右。
// ⚠️ 别把按钮改成和标签并排的网格：那样它会跑到右上角。用户退回来过一次。
ok('按钮排在题干之后（块级流：题干 → 按钮）', !!($('quiz-question').compareDocumentPosition(actions) & 4), '不在题干后面');
ok('题干区垫了高度（卡片才「长一点」）', parseFloat(declOf('.quiz-question', 'min-height')) >= 4, String(declOf('.quiz-question', 'min-height')));
ok('会/不会 靠右（右下角那一半）', declOf('.quiz-actions', 'justify-content') === 'flex-end', String(declOf('.quiz-actions', 'justify-content')));
ok('按钮没被网格摆到标签那一行', declOf('.quiz-actions', 'grid-area') === null, String(declOf('.quiz-actions', 'grid-area')));
ok('卡片本身不是网格 / 弹性行', declOf('.quiz-card', 'display') === null, String(declOf('.quiz-card', 'display')));

console.log('\n=== 3. 页脚：刷题页上没有（含它上面那条横线） ===');
ok('文档里没有 <footer>', doc.querySelector('footer') === null);
ok('没有 HTML5 那排技术标签', doc.querySelector('.badge') === null);
ok('没有版权行', !doc.body.textContent.includes('用一杯咖啡和一串代码搭起来的小站'));
ok('没有 astro · markdown · 自建服务器 那行', !doc.body.textContent.includes('自建服务器'));

console.log('\n=== 3b. 刷题页是预渲染的，不该带上任何「管理员才看得到」的东西 ===');
// 这一页没进 astro.config.mjs 的 SSR 名单，产物是静态文件，运行时中间件不参与，
// 所以 Astro.locals.admin 恒为 undefined —— 新建按钮和正文编辑器都不该出现。
// 反过来，如果哪天有人把这一页也改成按请求渲染，这几条会立刻红。
ok('没有左下角的「+」新建按钮', doc.querySelector('.new-fab') === null);
ok('没有「编辑正文」按钮', doc.querySelector('#body-edit-toggle') === null);
ok('产物里没有 new-panel', !HTML.includes('new-panel'));

console.log('\n=== 4. 首屏：还没拿到题，卡片不挂空壳 ===');
ok('卡片隐藏', card.hidden === true);

await tick();

console.log('\n=== 5. 拿到题之后 ===');
ok('探测了登录态（预渲染页拿不到，只能客户端问）', calls[0]?.url === '/api/auth/me');
ok('请求发到了 /api/quiz/next', calls.some((c) => c.url === '/api/quiz/next'));
ok('卡片显示', card.hidden === false);
ok('题干填进去了', $('quiz-question').innerHTML.includes('第一题的题干'));
ok(
	'章节徽章涂上了（章节是人工维护的，分错了一眼要能看见）',
	$('quiz-chapter-badge').textContent === '第3章 存储系统',
	JSON.stringify($('quiz-chapter-badge').textContent),
);
ok('会/不会 可见', know.hidden === false && dont.hidden === false);
ok('下一题 隐藏', next.hidden === true);
// 页头那行统计只剩题库自己的状态。那三个「进度」数字是全局共用的计数器
// （见 AGENTS.md），挂在页头会被当成「我的刷题进度」，2026-09-24 拿掉了。
const ov = $('quiz-overview').textContent;
ok('统计行不再报「已刷」', !ov.includes('已刷'), ov);
ok('不报正确率', !ov.includes('正确率'), ov);
ok('不报作答次数', !ov.includes('次作答'), ov);
ok('只留「待补充」（STATS: total 55 - ready 47 = 8）', ov === '待补充 8 题', ov);
ok('答案区隐藏', answer.hidden === true);

console.log('\n=== 6. 点「会」：答案展开，按钮换成一个「下一题」 ===');
know.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
ok('提交瞬间两个按钮就被锁住', know.disabled === true && dont.disabled === true);
await tick();
const ansCall = calls.find((c) => c.url === '/api/quiz/answer');
ok(
	'答案请求带上了题 id 和 knew:true',
	ansCall?.body?.id === 'note::第一题' && ansCall?.body?.knew === true,
);
ok('答案区显示', answer.hidden === false);
ok('答案内容填进去了', $('quiz-answer-body').innerHTML.includes('这是答案'));
ok('出处链接写好了', $('quiz-source').getAttribute('href') === '/notes/note/#a');
ok('会/不会 收起', know.hidden === true && dont.hidden === true);
ok('下一题 出现', next.hidden === false);

console.log('\n=== 7. 点「下一题」：带上 lastId，状态复位 ===');
next.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
const second = calls.filter((c) => c.url === '/api/quiz/next')[1];
ok('第二次抽题带了 lastId', second?.body?.lastId === 'note::第一题', JSON.stringify(second?.body));
ok('题干换成了第二题', $('quiz-question').innerHTML.includes('第二题的题干'));
ok(
	'换题后章节徽章跟着换（不残留上一题的）',
	$('quiz-chapter-badge').textContent === '第5章 中央处理器',
	JSON.stringify($('quiz-chapter-badge').textContent),
);
ok('答案区被清干净（不残留上一题）', answer.hidden === true && $('quiz-answer-body').innerHTML === '');
ok('下一题 又藏起来，会/不会 回来', next.hidden === true && know.hidden === false && dont.hidden === false);
ok('卡片仍然显示', card.hidden === false);

console.log('\n=== 8. 筛不到题时：卡片收起 + 给提示 ===');
mode = 'empty';
$('quiz-subject').dispatchEvent(new window.Event('change', { bubbles: true }));
await tick();
ok('卡片隐藏', card.hidden === true);
ok('给了提示文案', note.hidden === false && note.textContent.includes('没有可刷'));

console.log('\n=== 9. 键盘：1 = 会、2 = 不会、（答案展开后）空格/回车 = 下一题 ===');
mode = 'normal';
nextQueue = [Q1, Q2];
$('quiz-subject').dispatchEvent(new window.Event('change', { bubbles: true }));
await tick();
const key = (k, target) =>
	(target || doc).dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true }));

const before = calls.filter((c) => c.url === '/api/quiz/answer').length;
key('1');
await tick();
ok(
	'按 1 触发了「会」',
	calls.filter((c) => c.url === '/api/quiz/answer').length === before + 1,
);
ok('按 1 之后答案展开了', answer.hidden === false);
const nBefore = calls.filter((c) => c.url === '/api/quiz/next').length;
key('Enter');
await tick();
ok(
	'答案展开时按回车 = 下一题',
	calls.filter((c) => c.url === '/api/quiz/next').length === nBefore + 1,
);
ok('换题后答案又收起来了', answer.hidden === true);

console.log('\n=== 10. 下拉框里有真实选项 ===');
ok('学科下拉有选项', $('quiz-subject').options.length >= 1);
// 章节下拉的选项由服务端的 chapters facet 现算：一个「全部」+ 两章。
// 文案里括号是**题数总数**（2026-09-25 改的：没答案的题也抽得到了，
// 能抽到的池子就是全部，数字得和它一致）。
const chOpts = [...$('quiz-chapter').options];
ok('章节下拉有「全部」+ 两章', chOpts.length === 3, '实际 ' + chOpts.length);
ok('选项文案带题数总数', chOpts[2]?.textContent === '第3章 存储系统（23）', JSON.stringify(chOpts[2]?.textContent));
ok(
	'不是「可刷」的那个数（第3章 total 23 / ready 12）',
	!chOpts[2]?.textContent.includes('12'),
	JSON.stringify(chOpts[2]?.textContent),
);
ok('选项顺序就是服务端给的顺序（第N章前缀撑出来的课程顺序）', chOpts[1]?.value === '第2章 数据表示和运算' && chOpts[2]?.value === '第3章 存储系统');
// 空池那一轮（§8 把 mode 切成 empty）之后，三个 facet 都是空的：
// 章节下拉要能被清回「全部」，不能留下一批过期的章
ok('章节下拉筛完能退回「全部」', $('quiz-chapter').value === '');

console.log('\n=== 10b. 筛选挪进了侧边栏，但下拉本身没动 ===');
// 用户的要求是「把分类筛选放到左侧边栏」，抓手就是这几个 select 的 id。
// 它们必须仍然存在、仍然是 select、仍在同一个 .quiz-filters 里。
const side = doc.querySelector('.quiz-side');
const filters = doc.querySelector('.quiz-filters');
ok('.quiz-layout 存在', doc.querySelector('.quiz-layout') !== null);
ok('侧边栏存在', side !== null);
ok('筛选都在侧边栏里', side.contains(filters));
ok('学科仍是 select', $('quiz-subject')?.tagName === 'SELECT');
ok('题型仍是 select', $('quiz-kind')?.tagName === 'SELECT');
ok('章节仍是 select', $('quiz-chapter')?.tagName === 'SELECT');
ok(
	'三个下拉都在 .quiz-filters 里',
	filters.contains($('quiz-subject')) && filters.contains($('quiz-kind')) && filters.contains($('quiz-chapter')),
);
// ⚠️ 章节下拉是**常驻可见**的，不进 §0 的 HIDEABLE 名单（那份名单要求每个节点初始带 hidden）。
// 这里反过来盯一句：它自己不带 hidden，也不在被藏起来的「答案」那一档里。
ok('章节下拉常驻可见（不属于管理模式的「答案」那一档）', !$('quiz-chapter').hasAttribute('hidden') && !$('quiz-state-wrap').contains($('quiz-chapter')));
// 侧边栏只放这两个筛选 + 管理块，统计行仍在页头（用户明确要求不动它）
ok('统计行留在页头，没被搬进侧边栏', !side.contains($('quiz-overview')));
ok('卡片仍在主栏（不是侧边栏里）', !side.contains(card) && doc.querySelector('.quiz-main').contains(card));

console.log('\n=== 11. 未登录：总览开关**看得见**，要登录的东西一律看不见 ===');
// 这份 DOM 的 /api/auth/me 桩返回 {authed:false}。
// 2026-09-25 用户要求「把管理换成总览，所有人都可以看到并且筛选」——
// 所以 #quiz-admin（刷题 / 总览 那一块）现在是**常驻可见**的，这里反着盯它。
// 注意那**只是显示开关**，不是安全边界——真正的门在服务端
// （middleware.ts 的 GUARDED_QUIZ + 两个 admin 写路由里的 requireAdmin）。
ok('探测了登录态', calls.some((c) => c.url === '/api/auth/me'));
ok('「刷题 / 总览」这个块对未登录访客也可见', !$('quiz-admin').hasAttribute('hidden'), '仍然带 hidden');
ok('总览那颗 chip 的文案是「总览」', $('quiz-mode-admin').textContent === '总览', JSON.stringify($('quiz-mode-admin').textContent));
ok('总览 chip 就在那个可见的块里', $('quiz-admin').contains($('quiz-mode-admin')));
ok('管理面板隐藏（还没切过去）', $('quiz-admin-panel').hidden === true);
ok('答案筛选隐藏（总览里才出现）', $('quiz-state-wrap').hidden === true);
ok('导入按钮隐藏', $('quiz-import-open').hidden === true);
// 用户报的那个 bug：正常刷题页上不该看得见导入/编辑
ok('导入悬浮层隐藏', $('quiz-import-overlay').hidden === true);
ok('改答案悬浮层隐藏', $('quiz-edit-overlay').hidden === true);
ok('「修改答案」按钮隐藏', $('quiz-edit-toggle').hidden === true);
// 产物是静态文件（这一页是预渲染的），所以未登录访客能读到总览面板的整段标记。
// 那段标记里**不能有任何题库数据**——题目全靠点开时现拉。
// 断言只看**结构**，不 grep 裸字符串：类名在 <style> 里、字段名在内联 <script> 里，
// 都会原样出现在产物中，那样写出来的断言是假红（这条纪律见 CLAUDE.md 的测试章节）。
// 注意是 <li 后面跟空白或 > —— 直接 includes('<li') 会撞上 <link>，是条假红
ok('产物里一个 <li> 都没有', !/<li[\s>]/.test(HTML));
ok('总览列表在静态产物里是空的', $('quiz-admin-list').children.length === 0);
ok('产物里没有登录名', !HTML.includes('yjj'));

console.log('\n=== 12. 手工导入的题：出处那一行整行藏掉，不能挂死链 ===');
answerSource = Q3.source;
mode = 'normal';
nextQueue = [Q3];
$('quiz-subject').dispatchEvent(new window.Event('change', { bubbles: true }));
await tick();
ok('抽到手工题', $('quiz-question').innerHTML.includes('第三题的题干'));
ok('换题时出处行就藏了', $('quiz-source-wrap').hidden === true);
know.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
ok('答案展开', answer.hidden === false);
ok('出处那一行没出现', $('quiz-source-wrap').hidden === true);
ok(
	'href 被清掉了，不是字面量 "null"',
	$('quiz-source').getAttribute('href') !== 'null' &&
		$('quiz-source').getAttribute('href') !== 'undefined',
	'实际是 ' + $('quiz-source').getAttribute('href'),
);

console.log('\n=== 12b. 刷题卡片：没答案的题也能抽到，框是空的 + 框外一句提示 ===');
// 用户的原话：「原来没有答案的题目统统可以出现在刷题和总览界面，只不过答案显示框为空，
// 并在框外提示管理员还没有设置答案。」
// 服务端那一半（抽题不再 `WHERE ready = 1`）在 test-auth.mjs 里验，这里验页面这一半。
answerReady = 0;
answerSource = Q3.source;
mode = 'normal';
// 队列里留一道 Q2：下面那一「下一题」要真的换到另一道题上
// （队列空了的话 next() 会走「这个筛选下没有可刷的题了」那条早退分支，卡片整块藏掉，
//  验证不到「换题时提示跟着清」这件事）
nextQueue = [Q1, Q2];
$('quiz-subject').dispatchEvent(new window.Event('change', { bubbles: true }));
await tick();
ok('抽到了一道没答案的题', $('quiz-question').innerHTML.includes('第一题的题干'));
ok('作答前那句提示藏着', $('quiz-empty-note').hidden === true);
know.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
// ⚠️ 是「框露出来但是空的」，**不是**把整块藏掉
ok('答案框照常露出来', answer.hidden === false);
ok('框里是空的', $('quiz-answer-body').innerHTML === '', JSON.stringify($('quiz-answer-body').innerHTML));
ok(
	'框**外**给了提示（用的就是用户那句原话）',
	$('quiz-empty-note').hidden === false && $('quiz-empty-note').textContent === '管理员还没有设置答案',
	JSON.stringify($('quiz-empty-note').textContent),
);
ok('提示确实在答案框**外面**（不是框里）', !answer.contains($('quiz-empty-note')));
ok('没答案就不显示「出自」那一行', $('quiz-source-wrap').hidden === true);
ok('按钮换成「下一题」了', next.hidden === false && know.hidden === true);
// ⚠️ 这一条盯的是「框必须露着」那个约束本身：键盘的处理里，
// 「已经答过了」的判据就是 `!aEl.hidden`。框要是被藏掉，按 1 会再判一次「会」，
// 这道题就被重复计了两次。
const ansBeforeEmpty = calls.filter((c) => c.url === '/api/quiz/answer').length;
key('1');
await tick();
ok(
	'框露着的时候按 1 不会再答一次（否则会重复计数）',
	calls.filter((c) => c.url === '/api/quiz/answer').length === ansBeforeEmpty,
);
// 换题要把它一起清掉，否则上一题的提示会挂在一道有答案的题下面
next.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
ok('换到第二题了', $('quiz-question').innerHTML.includes('第二题的题干'));
ok('换题时提示跟着清掉', $('quiz-empty-note').hidden === true);
answerReady = 1;
answerSource = { id: 'note', title: '笔记一', url: '/notes/note/#a' };

console.log('\n=== 12c. 未登录访客走一遍总览：点开看渲染后的答案，但没有「修改答案」 ===');
// 用户的原话：「把刷题管理那的管理换成总览，所有人都可以看到并且筛选，
// 点击题目后会跳出 md 渲染之后的答案。但是如果是管理员状态就可以在答案显示框的旁边
// 增加一个修改答案。」
const anonMode = $('quiz-mode-admin');
anonMode.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
ok('未登录也切得进总览', $('quiz-admin-panel').hidden === false && card.hidden === true);
ok('答案筛选也露出来了', $('quiz-state-wrap').hidden === false);
const anonListCall = calls.find((c) => c.url.startsWith('/api/quiz/list'));
ok('拉的是公开的 /api/quiz/list', !!anonListCall, JSON.stringify(calls.map((c) => c.url)));
ok('没有再去打那条已经退休的 /api/quiz/admin/list', !calls.some((c) => c.url.startsWith('/api/quiz/admin/list')));
ok('列表渲染出两条（有答案的 + 没答案的）', doc.querySelectorAll('.quiz-admin-item').length === 2, '实际 ' + doc.querySelectorAll('.quiz-admin-item').length);
// 「我填的」是管理员视角：访客看到的是「有答案」（那不是他填的）
ok('访客看到的是「有答案」，不是「我填的」', doc.querySelectorAll('.quiz-admin-item')[0].textContent.includes('有答案'), JSON.stringify(doc.querySelectorAll('.quiz-admin-item')[0].textContent));
ok('没答案那条也出现在总览里', doc.querySelectorAll('.quiz-admin-item')[1].textContent.includes('没答案'));

// 点开一道有答案的
doc.querySelectorAll('.quiz-admin-item .quiz-admin-pick')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
ok('浮层打开', $('quiz-edit-overlay').hidden === false);
ok('打开的是「看」那一态，编辑器收着', $('quiz-item-view').hidden === false && $('quiz-edit-form').hidden === true);
ok('题干显示出来了', $('quiz-edit-question').textContent.includes('有答案的题'));
const itemCall = calls.find((c) => c.url === '/api/quiz/item');
ok('点了 /api/quiz/item，带上了题 id', itemCall?.body?.id === 'note::有答案的题', JSON.stringify(itemCall?.body));
await tick();
ok('答案是 **md 渲染之后**的 HTML（不是原文）', $('quiz-item-answer').innerHTML.includes('<p>渲染好的答案</p>'), JSON.stringify($('quiz-item-answer').innerHTML));
ok('没答案那句提示不出现', $('quiz-item-empty').hidden === true);
ok('出处行也给了', $('quiz-item-source-wrap').hidden === false && $('quiz-item-source').getAttribute('href') === '/notes/note/#a');
// 这就是「旁边」的意思：那颗按钮和「答案」标签同在一行（.quiz-answer-label--row），
// 而且整颗都在答案框那个容器里。
ok('「修改答案」在答案框那一行（旁边）', $('quiz-edit-toggle').closest('.quiz-answer-label--row') !== null && $('quiz-edit-toggle').closest('.quiz-answer') !== null);
ok('未登录看不到「修改答案」', $('quiz-edit-toggle').hidden === true);
ok('未登录也点不出编辑器（点了也没反应）', (() => { $('quiz-edit-toggle').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); return $('quiz-edit-form').hidden === true; })());
ok('答案框那一行的左右布局是从 CSS 来的', declOf('.quiz-answer-label--row', 'justify-content') === 'space-between', String(declOf('.quiz-answer-label--row', 'justify-content')));

// 再点开那道没答案的（列表连着点，中间不给 tick——顺带验时序保护不炸）
doc.querySelectorAll('.quiz-admin-item .quiz-admin-pick')[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
ok('换到没答案的题：题干跟着换', $('quiz-edit-question').textContent.includes('没答案的题'));
await tick();
ok('「看」那一态照常打开（不是整块藏掉）', $('quiz-item-view').hidden === false);
ok('答案框是空的', $('quiz-item-answer').innerHTML === '', JSON.stringify($('quiz-item-answer').innerHTML));
ok(
	'框**外**给了提示',
	$('quiz-item-empty').hidden === false && $('quiz-item-empty').textContent === '管理员还没有设置答案',
	JSON.stringify($('quiz-item-empty').textContent),
);
ok('提示在答案框**外面**', !$('quiz-item-answer').closest('.quiz-answer').contains($('quiz-item-empty')));
ok('没答案就不显示「出自」那一行', $('quiz-item-source-wrap').hidden === true);

$('quiz-mode-quiz').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await tick();
ok('切回刷题：总览面板收起来', $('quiz-admin-panel').hidden === true);
ok('切回刷题：答案筛选也收起来', $('quiz-state-wrap').hidden === true);

// ——————————————————————————————————————————————————————————————
// 下面这一份 DOM 是**登录后**的样子。必须另起一个 JSDOM：登录态是页面加载时
// 问一次就定下来的，同一份 DOM 里改不了。
// ——————————————————————————————————————————————————————————————

const ADMIN_ROWS = [
	{
		id: 'manual::手动导入::没答案的题',
		subject: '操作系统',
		kind: '简答',
		chapter: '第7章 IO',
		question: '这是一道没答案的题',
		note_title: '手动导入',
		ready: 0,
		origin: 'manual',
		mine: 0,
		answer: '',
		manual_answer: null,
	},
	{
		id: 'note::有答案的题',
		subject: '计算机组成原理',
		kind: '流程模拟',
		chapter: '第3章 存储系统',
		question: '这是一道有答案的题',
		note_title: '笔记一',
		ready: 1,
		origin: 'note',
		mine: 0,
		answer: '笔记里写的答案',
		manual_answer: null,
	},
	{
		id: 'note::我填过的题',
		subject: '计算机组成原理',
		kind: '流程模拟',
		chapter: '第5章 中央处理器',
		question: '这是一道我填过的题',
		note_title: '笔记一',
		ready: 1,
		origin: 'note',
		mine: 1,
		answer: '> **待补充**',
		manual_answer: '我自己填的答案',
	},
];

// /api/quiz/item 对上面那三行的回答。⚠️ 没答案那条的 answerHtml 是**空串**
// （服务端不发 `> **待补充**` 占位符的渲染结果），页面要据此露出空框 + 框外提示。
const ADMIN_ITEMS = {
	'manual::手动导入::没答案的题': {
		ready: 0,
		answerHtml: '',
		source: { id: '手动导入', title: '手动导入', url: null },
	},
	'note::有答案的题': {
		ready: 1,
		answerHtml: '<p>笔记里写的答案</p>',
		source: { id: 'note', title: '笔记一', url: '/notes/note/#a' },
	},
	'note::我填过的题': {
		ready: 1,
		answerHtml: '<p>我自己填的答案</p>',
		source: { id: 'note', title: '笔记一', url: '/notes/note/#b' },
	},
};

const adminCalls = [];
const adminDom = new JSDOM(HTML, {
	runScripts: 'dangerously',
	url: 'http://localhost/quiz/',
	beforeParse(window) {
		window.fetch = (url, opts) => {
			const body = opts && opts.body ? JSON.parse(opts.body) : null;
			adminCalls.push({ url, body });
			if (url === '/api/auth/me') {
				return Promise.resolve(resp({ authed: true, name: 'yjj' }));
			}
			if (url === '/api/quiz/next') {
				return Promise.resolve(
					resp({
						question: Q1,
						stats: STATS,
						subjects: [{ name: '操作系统', total: 1, ready: 0 }],
						kinds: [{ name: '简答', total: 1, ready: 0 }],
						chapters: CHAPTERS,
					}),
				);
			}
			// 列表走的是**公开**那条 /api/quiz/list（原 /api/quiz/admin/list 已退休）。
			// 它带着查询串，只能 startsWith。
			if (url.startsWith('/api/quiz/list')) {
				return Promise.resolve(
					resp({
						ok: true,
						rows: ADMIN_ROWS,
						total: ADMIN_ROWS.length,
						offset: 0,
						limit: 50,
						stats: STATS,
						subjects: [{ name: '操作系统', total: 1, ready: 0 }],
						kinds: [{ name: '简答', total: 1, ready: 0 }],
						chapters: CHAPTERS,
					}),
				);
			}
			// 点开一道题：拿渲染好的答案
			if (url === '/api/quiz/item') {
				const it = ADMIN_ITEMS[body.id];
				return Promise.resolve(
					it ? resp({ ok: true, id: body.id, ...it }) : resp({ error: '没有这道题' }, 404),
				);
			}
			if (url === '/api/quiz/admin/edit') {
				return Promise.resolve(resp({ ok: true, id: body.id, action: body.action }));
			}
			if (url === '/api/quiz/admin/import') {
				return Promise.resolve(resp({ ok: true, imported: 1, group: '手动导入' }));
			}
			return Promise.reject(new Error('没预料到的请求: ' + url));
		};
	},
});

const adoc = adminDom.window.document;
const a$ = (id) => adoc.getElementById(id);
// 浮层现在是**两态**：点列表里的一条先看到「看」（题干 + 渲染后的答案），
// 再点那颗「修改答案」才切到编辑器。这两个 helper 把这两步固定下来。
const aOpen = (i) =>
	adoc
		.querySelectorAll('.quiz-admin-item .quiz-admin-pick')[i]
		.dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
const aEdit = () => a$('quiz-edit-toggle').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));

console.log('\n=== 13. 登录后：总览里多出「导入题目」 ===');
// me() 是 resolve 的 promise，得先让它跑完
await tick();
await tick();
// ⚠️ #quiz-admin 现在**常驻可见**（总览对所有人开放），登录不再影响它——
// 这一节盯的是「登录多出来的那两颗按钮」里的第一颗。
ok('总览 chip 在那个块里', a$('quiz-admin').contains(a$('quiz-mode-admin')));
ok('总览那个块是可见的（登录与否都一样）', !a$('quiz-admin').hasAttribute('hidden'));
// 还没切模式，所以总览面板和它那个答案筛选都不该出现
ok('切之前总览面板仍隐藏', a$('quiz-admin-panel').hidden === true);
ok('切之前答案筛选隐藏', a$('quiz-state-wrap').hidden === true);
// 「导入题目」只在**总览里**出现（刷题模式点它没有意义），所以这会儿还藏着
ok('切之前「导入题目」也藏着', a$('quiz-import-open').hidden === true);
ok('刷题卡片照常显示', a$('quiz-card').hidden === false);

console.log('\n=== 14. 切到总览：卡片让位给题目列表 ===');
a$('quiz-mode-admin').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
await tick();
ok('刷题卡片隐藏', a$('quiz-card').hidden === true);
ok('总览面板显示', a$('quiz-admin-panel').hidden === false);
ok('答案筛选出现', a$('quiz-state-wrap').hidden === false);
ok('导入按钮出现（登录 + 总览，两个条件都齐了）', a$('quiz-import-open').hidden === false);
ok('模式按钮换了 active', a$('quiz-mode-admin').className.includes('active'));
ok('刷题按钮去掉 active', !a$('quiz-mode-quiz').className.includes('active'));
// 用户的要求：总览页右侧**先是列表**，两个表单都不常驻
ok('总览面板里只有列表，没有导入表单', !a$('quiz-admin-panel').contains(a$('quiz-import-form')));
ok('总览面板里只有列表，没有答案编辑器', !a$('quiz-admin-panel').contains(a$('quiz-edit-form')));
ok('切进总览时两个悬浮层都是收起的', a$('quiz-import-overlay').hidden && a$('quiz-edit-overlay').hidden);
// 导入按钮和总览按钮同一行
ok('导入按钮和总览按钮同一行', a$('quiz-import-open').parentNode === a$('quiz-mode-admin').parentNode);
ok('那颗 chip 在侧边栏里', a$('quiz-import-open').closest('.quiz-side') !== null);
const listCall = adminCalls.find((c) => c.url.startsWith('/api/quiz/list'));
ok('拉了列表（公开那条 /api/quiz/list）', !!listCall, JSON.stringify(adminCalls.map((c) => c.url)));
ok('列表请求带了 state', listCall?.url.includes('state='));
ok('列表请求带了学科/题型', listCall?.url.includes('subject=') && listCall?.url.includes('kind='));
ok('列表请求也带了章节', listCall?.url.includes('chapter='));

const items = adoc.querySelectorAll('.quiz-admin-item');
ok('列表渲染出三条', items.length === 3, '实际 ' + items.length);
ok('没答案那条带 todo 标记', items[0].className.includes('quiz-admin-item--todo'));
ok('有答案那条不带 todo', !items[1].className.includes('quiz-admin-item--todo'));
ok('题干用纯文本渲染', items[0].textContent.includes('这是一道没答案的题'));
ok('没答案的标了「没答案」', items[0].textContent.includes('没答案'));
ok('我填过的标了「我填的」', items[2].textContent.includes('我填的'));
// 章节在列表里也要看得见——不然「按章节筛出来的对不对」没法核对
ok('列表里带章节', items[0].querySelector('.quiz-admin-ch')?.textContent === '第7章 IO', JSON.stringify(items[0].textContent));
ok('每条的章节跟着自己那一行走', items[1].querySelector('.quiz-admin-ch')?.textContent === '第3章 存储系统' && items[2].querySelector('.quiz-admin-ch')?.textContent === '第5章 中央处理器');
ok('总数显示出来了', a$('quiz-admin-count').textContent.includes('3'));

console.log('\n=== 14b. 两个表单是悬浮层：居中，点背景 / 按 Esc 关掉 ===');
// 用户的要求：表单不要常驻在版面上，「点击按钮后再悬浮在屏幕中央」。
// 版面上不在 = 上面那两条 contains 断言；「悬浮 + 居中」只能从产物 CSS 里验。
// （cssRules / declOf 在文件最上面定义。）
ok('悬浮层是 position:fixed 铺满屏幕的', declOf('.quiz-overlay', 'position') === 'fixed', String(declOf('.quiz-overlay', 'position')));
ok('并且四边贴边（inset:0）', declOf('.quiz-overlay', 'inset') === '0', String(declOf('.quiz-overlay', 'inset')));
ok('横向居中', declOf('.quiz-overlay', 'justify-content') === 'center');
ok('纵向居中', declOf('.quiz-overlay', 'align-items') === 'center');
ok('层级在内容之上', Number(declOf('.quiz-overlay', 'z-index')) >= 10, String(declOf('.quiz-overlay', 'z-index')));
// 悬浮层套着弹窗；弹窗是可滚动的（答案很长时不能把关闭按钮顶出屏幕）
ok('弹窗存在', a$('quiz-import-overlay').querySelector('.quiz-modal') !== null);
ok('弹窗限高可滚', declOf('.quiz-modal', 'max-height') !== null && declOf('.quiz-modal', 'overflow-y') === 'auto');

const impOverlay = a$('quiz-import-overlay');
a$('quiz-import-open').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('点导入按钮：悬浮层开', impOverlay.hidden === false);
// 点弹窗**里面**不该关——只有背景才算「点外面」
impOverlay.querySelector('.quiz-modal').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('点弹窗内部不关', impOverlay.hidden === false);
impOverlay.dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('点背景关掉', impOverlay.hidden === true);

a$('quiz-import-open').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('再开一次', impOverlay.hidden === false);
adoc.dispatchEvent(new adminDom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
ok('按 Esc 关掉', impOverlay.hidden === true);

console.log('\n=== 15. 登录后点一条题：先看答案，再点「修改答案」进编辑器 ===');
aOpen(2);
ok('浮层打开', a$('quiz-edit-overlay').hidden === false);
ok('先看到的是「看」那一态，编辑器还不出来', a$('quiz-item-view').hidden === false && a$('quiz-edit-form').hidden === true);
ok('题干显示出来了', a$('quiz-edit-question').textContent.includes('我填过的题'));
await tick();
ok('「看」那一态里是渲染后的答案', a$('quiz-item-answer').innerHTML.includes('<p>我自己填的答案</p>'), JSON.stringify(a$('quiz-item-answer').innerHTML));
ok('题目标题是「题目」', a$('quiz-edit-title').textContent === '题目', JSON.stringify(a$('quiz-edit-title').textContent));
// 登录后才有的那颗按钮：管理员在答案框旁边能直接改
ok('登录后「修改答案」露出来了', a$('quiz-edit-toggle').hidden === false);
aEdit();
ok('点「修改答案」：切到编辑器', a$('quiz-edit-form').hidden === false && a$('quiz-item-view').hidden === true);
ok('题目标题换成「改答案」', a$('quiz-edit-title').textContent === '改答案', JSON.stringify(a$('quiz-edit-title').textContent));
ok(
	'预填的是我填的那份，不是笔记原文',
	a$('quiz-edit-answer').value === '我自己填的答案',
	'实际是 ' + JSON.stringify(a$('quiz-edit-answer').value),
);
ok('填过的题给了「恢复笔记原文」按钮', a$('quiz-edit-revert').hidden === false);
ok('派生的题不给「删除」按钮', a$('quiz-edit-delete').hidden === true);
// 编辑浮层里那个章节下拉：选项 = 「未分类」+ 当前 facets，选中值就是这道题的章节。
// ⚠️ 兜底那条很关键：当前值不在 facets 里时要插进去，否则 <select> 会把 value
// 落回第一项，一打开浮层就等于悄悄改了章节。
const edCh = a$('quiz-edit-chapter');
ok('编辑浮层有章节下拉', edCh?.tagName === 'SELECT');
ok('选中值是这道题的章节', edCh.value === '第5章 中央处理器', JSON.stringify(edCh.value));
const edChVals = () => [...edCh.options].map((o) => o.value).join('|');
ok(
	'选项 = 未分类 + facets + 「当前值」兜底（第5章不在 facets 里，兜底插在最后）',
	edChVals() === '未分类|第2章 数据表示和运算|第3章 存储系统|第5章 中央处理器',
	edChVals(),
);

console.log('\n=== 16. 打开一道手工导入的题：可以删 ===');
aOpen(0);
ok('又回到「看」那一态（不残留上一题的编辑器）', a$('quiz-item-view').hidden === false && a$('quiz-edit-form').hidden === true);
ok('编辑的是手工题', a$('quiz-edit-question').textContent.includes('没答案的题'));
// 这就是用户要的第 2 条：没答案的题也出现在总览里，点开是空框 + 框外提示
await tick();
ok('没答案：框是空的', a$('quiz-item-answer').innerHTML === '', JSON.stringify(a$('quiz-item-answer').innerHTML));
ok(
	'没答案：框**外**给了提示',
	a$('quiz-item-empty').hidden === false && a$('quiz-item-empty').textContent === '管理员还没有设置答案',
	JSON.stringify(a$('quiz-item-empty').textContent),
);
aEdit();
ok('手工题可以删', a$('quiz-edit-delete').hidden === false);
ok('没填过的题不给「恢复原文」', a$('quiz-edit-revert').hidden === true);
// 章节下拉是**每次打开重建**的：上一题兜底插进去的那一项不能留下来
ok('换一道题：选中值跟着换', a$('quiz-edit-chapter').value === '第7章 IO');
ok('换一道题：兜底那一项不累积', edChVals() === '未分类|第2章 数据表示和运算|第3章 存储系统|第7章 IO', edChVals());

console.log('\n=== 17. 空答案不许保存（要走「撤销」那条路） ===');
a$('quiz-edit-answer').value = '   ';
a$('quiz-edit-form').dispatchEvent(new adminDom.window.Event('submit', { bubbles: true, cancelable: true }));
await tick();
ok('没发保存请求', !adminCalls.some((c) => c.url === '/api/quiz/admin/edit'));
ok('给了错因提示', a$('quiz-edit-msg').textContent.includes('不能为空'));

console.log('\n=== 18. 填上答案保存：这题转到「有答案」 ===');
// 列表的 url 带着查询串（?offset=…&subject=…），只能 startsWith 不能 ===
const listCount = () => adminCalls.filter((c) => c.url.startsWith('/api/quiz/list')).length;
const editCallsBefore = listCount();
a$('quiz-edit-answer').value = '我补的答案';
a$('quiz-edit-form').dispatchEvent(new adminDom.window.Event('submit', { bubbles: true, cancelable: true }));
await tick();
await tick();
const saveCall = adminCalls.find((c) => c.url === '/api/quiz/admin/edit');
ok('发了保存请求', saveCall?.body?.action === 'save', JSON.stringify(saveCall?.body));
ok('带上了题 id', saveCall?.body?.id === 'manual::手动导入::没答案的题');
ok('带上了答案', saveCall?.body?.answer === '我补的答案');
ok('编辑器关掉了', a$('quiz-edit-overlay').hidden === true);
ok(
	'保存后重新拉了列表（这题该从「没答案」里消失）',
	listCount() === editCallsBefore + 1,
	'实际 ' + listCount() + '，之前 ' + editCallsBefore,
);

console.log('\n=== 19. 列表里的删除要确认两次（删是不可逆的） ===');
aOpen(0);
aEdit();
const delBtn = a$('quiz-edit-delete');
const delCallsBefore = adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').length;
delBtn.dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
ok(
	'第一次点不发删除请求',
	adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').length === delCallsBefore,
);
ok('按钮改成确认文案', delBtn.textContent.includes('再点一次'));
delBtn.dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
await tick();
const delCall = adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').pop();
ok('第二次点才真的删', delCall?.body?.action === 'delete', JSON.stringify(delCall?.body));
ok('编辑器关掉了', a$('quiz-edit-overlay').hidden === true);

console.log('\n=== 20. 总览模式的筛选就是侧边栏那两个下拉 ===');
// 用户的原话：「管理功能的筛选也在侧边栏实现，因为那样可以复用原来的学科和题型筛选」。
// 这里验的就是这件事：在总览模式里动侧边栏那两个下拉，重新拉的是**列表**。
const listBeforeFilter = listCount();
// 换学科要**顺手清掉题型和章节**（2026-09-25 起）：这两个下拉的候选项是按学科
// 列的（服务端 facets 跟着 subject 走），旧学科的取值在新学科里可能根本不存在——
// 留着就会带着一个「新学科里没有的章节」去查，列表空着、而下拉自己会悄悄退回
// 「全部」，界面和请求对不上。先摆上两个非空值，再换学科，盯它们被清掉。
a$('quiz-kind').value = '简答';
a$('quiz-chapter').value = '第3章 存储系统';
a$('quiz-subject').value = '操作系统';
a$('quiz-subject').dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
await tick();
ok(
	'换学科把题型清空了',
	a$('quiz-kind').value === '',
	JSON.stringify(a$('quiz-kind').value),
);
ok(
	'换学科把章节清空了',
	a$('quiz-chapter').value === '',
	JSON.stringify(a$('quiz-chapter').value),
);
// ⚠️ 清空是**本地**做的，不能因此多发一次请求——下面这条同时盯着这一点。
const filtCall = adminCalls.filter((c) => c.url.startsWith('/api/quiz/list')).pop();
ok('改学科筛选重新拉了列表', listCount() === listBeforeFilter + 1, '实际 ' + listCount());
ok('并且把学科带进了查询', filtCall?.url.includes('subject=' + encodeURIComponent('操作系统')));
// 管理模式里**不能**去抽题：那是刷题模式的事
ok(
	'管理模式里改筛选不会发抽题请求',
	adminCalls.filter((c) => c.url === '/api/quiz/next').length === 1,
);

a$('quiz-kind').value = '简答';
a$('quiz-kind').dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
await tick();

console.log('\n=== 20c. 编辑浮层里改章节：改一下就发请求（不和答案一起提交） ===');
// 章节是**人工维护**的一列（不是笔记派生），所以管理界面必须能改它；
// 它又和答案无关，所以走的是 change 即存这条路，不混进「保存」那个按钮里。
const editCallsAt20c = adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').length;
aOpen(1);
aEdit();
ok('开的是第二道（第3章 存储系统）', a$('quiz-edit-chapter').value === '第3章 存储系统', JSON.stringify(a$('quiz-edit-chapter').value));

// 选到同一章不该白发一次请求
a$('quiz-edit-chapter').value = '第3章 存储系统';
a$('quiz-edit-chapter').dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
await tick();
ok(
	'没换成别的章就不发请求',
	adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').length === editCallsAt20c,
);

// ⚠️ 只能从这个下拉**已有的**选项里挑：赋一个不在 options 里的值，DOM 会把 value 落成 ''
// （第一版就是这么写的，结果发出去一个空章节）。
const listBeforeChapter = listCount();
a$('quiz-edit-chapter').value = '第2章 数据表示和运算';
a$('quiz-edit-chapter').dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
await tick();
await tick();
const chCall = adminCalls.filter((c) => c.url === '/api/quiz/admin/edit').pop();
ok('发了 chapter 动作', chCall?.body?.action === 'chapter', JSON.stringify(chCall?.body));
ok('带上了题 id', chCall?.body?.id === 'note::有答案的题', JSON.stringify(chCall?.body?.id));
ok('带上了新章节', chCall?.body?.chapter === '第2章 数据表示和运算', JSON.stringify(chCall?.body?.chapter));
ok('说了改成哪一章', a$('quiz-edit-msg').textContent.includes('第2章 数据表示和运算'), JSON.stringify(a$('quiz-edit-msg').textContent));
ok(
	'改完重拉列表（新章节要立刻出现在侧边栏下拉里）',
	listCount() === listBeforeChapter + 1,
	'实际 ' + listCount() + '，之前 ' + listBeforeChapter,
);
ok('浮层没被关掉（改章节不该打断编辑）', a$('quiz-edit-overlay').hidden === false);
adoc.dispatchEvent(new adminDom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
ok('按 Esc 收起', a$('quiz-edit-overlay').hidden === true);

console.log('\n=== 20d. 章节筛选和总览那两个下拉走同一条路 ===');
// 侧边栏那三个下拉在总览模式里驱动列表，参数是同一组（subject / kind / chapter）。
const listBeforeChFilt = listCount();
a$('quiz-chapter').value = '第3章 存储系统';
a$('quiz-chapter').dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
await tick();
const chFiltCall = adminCalls.filter((c) => c.url.startsWith('/api/quiz/list')).pop();
ok('改章节筛选重新拉了列表', listCount() === listBeforeChFilt + 1, '实际 ' + listCount());
ok(
	'并且把章节带进了查询',
	chFiltCall?.url.includes('chapter=' + encodeURIComponent('第3章 存储系统')),
	chFiltCall?.url,
);
ok(
	'总览模式里改章节不会去抽题',
	adminCalls.filter((c) => c.url === '/api/quiz/next').length === 1,
);

console.log('\n=== 20b. 导入表单：跟着侧边栏走，单条 / 批量可切 ===');
a$('quiz-import-open').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('导入区打开', a$('quiz-import-overlay').hidden === false);
ok('单条那块显示', a$('quiz-import-single').hidden === false);
ok('批量那块隐藏', a$('quiz-import-bulk').hidden === true);
ok('学科被带过来了（跟着侧边栏当前筛选）', a$('quiz-import-subject').value === '操作系统');
ok('题型被带过来了', a$('quiz-import-kind').value === '简答');
// 章节：侧边栏选了哪一章就带哪一章（它是必填的，留空提交不了）。
// ⚠️ 它和上面两个不同：**每次开都跟着侧边栏走**，不沿用「上一批填的那章」——
// 侧边栏换了章、框里还是旧值，就会把新题悄悄分错。
ok('章节候选用 datalist 提供', adoc.getElementById('quiz-chapter-list') !== null);
ok(
	'章节被带过来了（跟着侧边栏当前筛选，不是上一次输入）',
	a$('quiz-import-chapter').value === '第3章 存储系统',
	JSON.stringify(a$('quiz-import-chapter').value),
);
const radios = adoc.querySelectorAll('input[name="quiz-import-mode"]');
radios[1].checked = true;
radios[1].dispatchEvent(new adminDom.window.Event('change', { bubbles: true }));
ok('切到批量后单条那块藏了', a$('quiz-import-single').hidden === true);
ok('批量那块出来了', a$('quiz-import-bulk').hidden === false);
ok('学科候选用 datalist 提供', adoc.getElementById('quiz-subject-list') !== null);

console.log('\n=== 21. 批量导入：粘 Markdown 就发出去 ===');
a$('quiz-import-text').value = '### 粘进来的题\n答案正文';
a$('quiz-import-form').dispatchEvent(new adminDom.window.Event('submit', { bubbles: true, cancelable: true }));
await tick();
await tick();
const impCall = adminCalls.find((c) => c.url === '/api/quiz/admin/import');
ok('发了批量导入', impCall?.body?.mode === 'bulk', JSON.stringify(impCall?.body));
ok('粘的原文带上了', impCall?.body?.text === '### 粘进来的题\n答案正文');
ok('学科题型带上了', impCall?.body?.subject === '操作系统' && impCall?.body?.kind === '简答');
ok('章节也带上了（服务端会拦空的）', impCall?.body?.chapter === '第3章 存储系统', JSON.stringify(impCall?.body?.chapter));
ok('提示导入成功', a$('quiz-import-msg').textContent.includes('1 题'));
ok('导入后清了文本框（学科题型留着，连着导是常态）', a$('quiz-import-text').value === '');

console.log('\n=== 22. 切回刷题：卡片回来，管理面板和两个表单一起收起来 ===');
// 切回去之前先把两个悬浮层都打开——用户报过的 bug 就是「刷题页上看得见导入 / 改答案」。
// 光靠初始不渲染不够：在管理模式里开过、再切回刷题模式，也必须一起收掉。
a$('quiz-import-open').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('切模式前把导入悬浮层先开着', a$('quiz-import-overlay').hidden === false);
adoc
	.querySelectorAll('.quiz-admin-item .quiz-admin-pick')[0]
	.dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
ok('顺手把改答案悬浮层也开着', a$('quiz-edit-overlay').hidden === false);
a$('quiz-mode-quiz').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
await tick();
ok('管理面板藏了', a$('quiz-admin-panel').hidden === true);
ok('答案筛选藏了', a$('quiz-state-wrap').hidden === true);
ok('导入按钮藏了', a$('quiz-import-open').hidden === true);
ok('导入悬浮层跟着收起', a$('quiz-import-overlay').hidden === true);
ok('改答案悬浮层跟着收起', a$('quiz-edit-overlay').hidden === true);
ok('卡片回来了', a$('quiz-card').hidden === false);
ok('模式按钮换回去了', a$('quiz-mode-quiz').className.includes('active'));
// 用户的原话：「正常刷题页都能看到导入和答案编辑内容，这是不对的」。
// 上面每条都查了 hidden，但 hidden 只是属性——真浏览器里作者样式的 display 能盖掉它。
// 地基规则在 §0 验过；这里再加一条：这两个表单在版面上确实不在主栏里。
const quizMain = adoc.querySelector('.quiz-main');
ok('主栏在', quizMain !== null);
ok('导入表单不在主栏版面上', !quizMain.contains(a$('quiz-import-form')));
ok('答案编辑器不在主栏版面上', !quizMain.contains(a$('quiz-edit-form')));
ok('两个表单都在悬浮层里', a$('quiz-import-form').closest('.quiz-overlay') !== null && a$('quiz-edit-form').closest('.quiz-overlay') !== null);

console.log('\n=== 23. 管理模式下键盘快捷键不生效 ===');
// 管理面板里全是输入框，按 1/2 想打字却把题判了「会/不会」是最糟的意外。
// 焦点在 <input> 上时本来就该被放行，但焦点在别处（比如刚点完按钮）时也得挡住。
a$('quiz-mode-admin').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
const ansBefore = adminCalls.filter((c) => c.url === '/api/quiz/answer').length;
adoc.body.dispatchEvent(new adminDom.window.KeyboardEvent('keydown', { key: '1', bubbles: true }));
adoc.body.dispatchEvent(new adminDom.window.KeyboardEvent('keydown', { key: '2', bubbles: true }));
await tick();
ok(
	'按 1 / 2 没触发作答',
	adminCalls.filter((c) => c.url === '/api/quiz/answer').length === ansBefore,
);

console.log('\n=== 24. 会话过期（401）不该把人赶出总览 ===');
// 总览是公开的（/api/quiz/list 谁都能读），所以 401 只该收起**要登录的两颗按钮**，
// 不该像以前那样把整个面板藏掉、把刷题卡片翻出来（那是「总览只有管理员能看」时代的写法）。
// ⚠️ 这一节放**最后**：它会把页面里的 canAdmin 打成 false，后面不再有依赖它的用例。
const realFetch = adminDom.window.fetch;
adminDom.window.fetch = (url, opts) =>
	url.startsWith('/api/quiz/list') ? Promise.resolve(resp({ error: '请先登录' }, 401)) : realFetch(url, opts);
a$('quiz-admin-refresh').dispatchEvent(new adminDom.window.MouseEvent('click', { bubbles: true }));
await tick();
await tick();
ok('401 之后总览面板还在', a$('quiz-admin-panel').hidden === false);
ok('401 之后也没被翻回刷题卡片', a$('quiz-card').hidden === true);
ok('401 收起了「导入题目」', a$('quiz-import-open').hidden === true);
ok('401 收起了「修改答案」', a$('quiz-edit-toggle').hidden === true);
ok('并且说了一句「登录已过期」', a$('quiz-note').textContent.includes('登录已过期'), JSON.stringify(a$('quiz-note').textContent));

console.log('\n────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
