// 登录 + 写接口鉴权的端到端验证。
//
// 起一个**真的服务进程**（dist/server/entry.mjs），DATA_DIR 指到一个临时目录
// （所以用的是一个一次性的空库，碰不到 data/ 里那份真的），然后拿 fetch 一条条打。
//
// 需要先 `npm run build`。跑：npm run test
//
// 两条纪律，改这个文件之前先读：
//
//   1. **绝不拿真实内容当测试数据。** 以前出过事：测试往真笔记里写，把内容覆盖了。
//      所以这里凡是「发一个写请求」的用例，都刻意让它**死在参数校验上**
//      （未知的 collection → 400），既证明「鉴权过了」，又保证磁盘一个字节没动。
//      跑完还会再核对一遍 src/content 的文件清单，确认真的没多、没少、没变。
//
//   2. **不依赖用例之间的顺序之外的东西。** 限流是进程内存里按 IP 记的，
//      而这里所有请求都来自 127.0.0.1 同一个 IP——所以「触发锁定」必须放在
//      **最后**，否则后面所有的登录都会 429。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const ENTRY = path.join(ROOT, 'dist', 'server', 'entry.mjs');
const CONTENT = path.join(ROOT, 'src', 'content');

const ACCOUNT = 'yjj';
const PASSWORD = '0000';

if (!fs.existsSync(ENTRY)) {
	console.error('✗ 找不到 ' + ENTRY);
	console.error('  先跑一次 `npm run build`，这个脚本验的是构建产物加真服务。');
	process.exit(1);
}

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

/** 磁盘快照：用来证明「测试没有写坏任何东西」 */
function snapshot(dir) {
	const out = [];
	const walk = (d, rel) => {
		let entries;
		try {
			entries = fs.readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const r = rel ? rel + '/' + e.name : e.name;
			if (e.isDirectory()) walk(path.join(d, e.name), r);
			else out.push(r + ':' + fs.statSync(path.join(d, e.name)).size);
		}
	};
	walk(dir, '');
	return out.join('\n');
}

const contentBefore = snapshot(CONTENT);
const dataBefore = snapshot(path.join(ROOT, 'data'));

// —— 起一个一次性环境 ——
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zyj-auth-test-'));
const port = 41000 + Math.floor(Math.random() * 2000);
const base = `http://127.0.0.1:${port}`;

console.log(`\n临时环境：${tmp}`);
console.log(`服务端口：${port}`);

const child = spawn(process.execPath, [ENTRY], {
	env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmp },
	stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (b) => (serverLog += b));
child.stderr.on('data', (b) => (serverLog += b));

const cleanup = () => {
	// 用 PID 杀，不用 pkill -f：那个模式会匹配到本进程自己的命令行。
	if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
	fs.rmSync(tmp, { recursive: true, force: true });
};

async function waitForServer() {
	for (let i = 0; i < 120; i++) {
		if (child.exitCode !== null) throw new Error('服务进程提前退出了：\n' + serverLog);
		try {
			const res = await fetch(base + '/api/auth/me');
			if (res.ok) return;
		} catch {
			/* 还没起来 */
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error('等服务起来超时了（30s）：\n' + serverLog);
}

const post = (p, body, opts = {}) =>
	fetch(base + p, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
		body: JSON.stringify(body),
	});

const get = (p, cookie) =>
	fetch(base + p, { headers: cookie ? { Cookie: cookie } : {} });

/** 从 Set-Cookie 里取出我们要的那一个（顺便验它的属性） */
function readSetCookie(res) {
	const all = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
	return all.find((c) => c.startsWith('zyj_sid=')) || '';
}

try {
	await waitForServer();

	// —— 先用 CLI 建账号。这一步同时是「CLI 和 auth.ts 的 schema 没有漂移」的验证：
	//    账号是 CLI 建的，登录是由服务端的 auth.ts 验的，两边对不上这里就红。——
	console.log('\n=== 0. CLI 建账号（scripts/admin.mjs） ===');
	const cli = spawn(process.execPath, [path.join(ROOT, 'scripts', 'admin.mjs'), 'set', ACCOUNT, PASSWORD], {
		env: { ...process.env, DATA_DIR: tmp },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let cliOut = '';
	cli.stdout.on('data', (b) => (cliOut += b));
	cli.stderr.on('data', (b) => (cliOut += b));
	const cliCode = await new Promise((r) => cli.on('exit', r));
	ok('admin.mjs set 退出码为 0', cliCode === 0, cliOut.trim());
	ok('库里建出了 site.db', fs.existsSync(path.join(tmp, 'site.db')));
	ok('输出里没回显明文口令', !cliOut.includes(PASSWORD), cliOut.trim());

	const raw = fs.readFileSync(path.join(tmp, 'site.db'));
	ok('库文件里搜不到明文口令', !raw.includes(PASSWORD));

	console.log('\n=== 1. 未登录：三个写接口一个都不通 ===');
	const anonSave = await post('/api/content/save', { collection: 'blog', id: 'x', body: 'y' });
	ok('POST /api/content/save → 401', anonSave.status === 401, '实际 ' + anonSave.status);
	const anonCreate = await post('/api/content/create', {});
	ok('POST /api/content/create → 401', anonCreate.status === 401, '实际 ' + anonCreate.status);
	const anonMeta = await get('/api/content/meta?collection=blog');
	ok('GET /api/content/meta → 401', anonMeta.status === 401, '实际 ' + anonMeta.status);
	const anonMe = await (await get('/api/auth/me')).json();
	ok('GET /api/auth/me → authed:false', anonMe.authed === false && anonMe.name === null);

	console.log('\n=== 2. 错口令：401，且带上一个不存在的账号也是 401 ===');
	const wrong1 = await post('/api/auth/login', { name: ACCOUNT, password: 'xxxx' });
	ok('错口令 → 401', wrong1.status === 401, '实际 ' + wrong1.status);
	const wrongUser = await post('/api/auth/login', { name: 'nobody', password: 'whatever' });
	ok('不存在的账号 → 也是 401（不泄漏账号是否存在）', wrongUser.status === 401);

	console.log('\n=== 3. 正确口令：拿到会话 cookie ===');
	const login = await post('/api/auth/login', { name: ACCOUNT, password: PASSWORD });
	ok('登录 → 200', login.status === 200, '实际 ' + login.status);
	const setCookie = readSetCookie(login);
	ok('下发了 zyj_sid cookie', setCookie !== '');
	ok('cookie 是 HttpOnly', /HttpOnly/i.test(setCookie));
	ok('cookie 是 SameSite=Lax', /SameSite=Lax/i.test(setCookie));
	ok('cookie **没有** Secure（站点是明文 http）', !/;\s*Secure/i.test(setCookie), setCookie);
	ok('cookie 值够长（32 字节随机）', /zyj_sid=[A-Za-z0-9_-]{40,}/.test(setCookie));

	const cookie = setCookie.split(';')[0];
	const me = await (await get('/api/auth/me', cookie)).json();
	ok('GET /api/auth/me → authed:true', me.authed === true && me.name === ACCOUNT);

	console.log('\n=== 4. 已登录：鉴权放行，但**参数校验**必须拦住（磁盘一个字节不动） ===');
	const authedSave = await post(
		'/api/content/save',
		{ collection: 'not-a-collection', id: 'x', body: 'y' },
		{ headers: { Cookie: cookie } },
	);
	ok(
		'带 cookie 但 collection 非法 → 400（不是 401，说明鉴权过了、死在后面）',
		authedSave.status === 400,
		'实际 ' + authedSave.status,
	);
	const authedSave2 = await post(
		'/api/content/save',
		{ collection: 'blog', id: 'definitely-not-a-real-post', body: 'y' },
		{ headers: { Cookie: cookie } },
	);
	ok('带 cookie 但 id 不存在 → 404', authedSave2.status === 404, '实际 ' + authedSave2.status);
	const authedCreate = await post(
		'/api/content/create',
		{ collection: 'not-a-collection' },
		{ headers: { Cookie: cookie } },
	);
	ok('create 也是 400 而不是 401', authedCreate.status === 400, '实际 ' + authedCreate.status);

	console.log('\n=== 5. CSRF 兜底：跨站 Origin 被拒 ===');
	const cross = await post(
		'/api/content/save',
		{ collection: 'blog', id: 'x', body: 'y' },
		{ headers: { Cookie: cookie, Origin: 'http://evil.example' } },
	);
	ok('带跨站 Origin → 403', cross.status === 403, '实际 ' + cross.status);
	const sameOrigin = await post(
		'/api/content/save',
		{ collection: 'blog', id: 'x', body: 'y' },
		{ headers: { Cookie: cookie, Origin: base } },
	);
	ok('同站 Origin 照常放行（403 不是误伤）', sameOrigin.status !== 403, '实际 ' + sameOrigin.status);

	console.log('\n=== 6. 页面上的编辑器：同一份产物，登录与否看到的不一样 ===');
	// 挑一篇真实存在的文章来请求（只读，不写）。文件名主干就是 id。
	const blogDir = path.join(CONTENT, 'blog');
	const slug = fs
		.readdirSync(blogDir)
		.filter((n) => /\.(md|mdx)$/i.test(n))
		.map((n) => n.replace(/\.(md|mdx)$/i, ''))
		.sort()[0];
	ok('找得到一篇用来验的文章', !!slug, blogDir);

	const pageAnon = await (await get(`/blog/${encodeURIComponent(slug)}/`)).text();
	ok('未登录：页面 200 且有正文', pageAnon.includes('post-body'));
	ok('未登录：没有「编辑正文」', !pageAnon.includes('body-edit-toggle'));
	ok('未登录：没有左下角的「+」', !pageAnon.includes('new-fab'));

	const pageAuthed = await (await get(`/blog/${encodeURIComponent(slug)}/`, cookie)).text();
	ok('已登录：出现「编辑正文」', pageAuthed.includes('body-edit-toggle'));
	ok('已登录：出现左下角的「+」', pageAuthed.includes('new-fab'));

	console.log('\n=== 7. /admin/ 页 ===');
	// 断言一律用 `id="x"` / `class="x"` 这种**带引号的写法**，不能用裸的 `x`。
	// 原因：这一页的 scoped <style> 每次都会输出，里面写着 `.admin-list {`、`.admin-login {`；
	// 而 <script is:inline> 也在条件块外面，两种状态下都带着
	// `getElementById('admin-logout')`。用裸字符串会出现**假绿**——表单/清单根本没渲染，
	// 断言照样通过。带引号的写法只可能出现在真的标记里。
	const adminAnon = await (await get('/admin/')).text();
	ok('未登录：有登录表单', adminAnon.includes('id="admin-login"'));
	ok(
		'未登录：不列出任何内容',
		!adminAnon.includes('class="admin-list"') && !adminAnon.includes('class="admin-group"'),
	);

	const adminAuthed = await (await get('/admin/', cookie)).text();
	ok('已登录：有退出按钮', adminAuthed.includes('id="admin-logout"'));
	ok('已登录：列出内容清单', adminAuthed.includes('class="admin-list"'));

	// 光看 class 还不够——「不列出任何内容」的实质是**标题看不见**。
	// 从已登录那份里取出第一条真实链接，再确认未登录那份里没有它。
	const listed = (adminAuthed.match(/class="admin-list"[\s\S]*?<a href="([^"]+)"/) || [])[1] || '';
	ok('已登录：清单里第一条是真链接', listed.startsWith('/'), listed || '(没抓到)');
	ok(
		'未登录：那条链接一个字都没漏出来',
		listed !== '' && !adminAnon.includes(`href="${listed}"`),
		listed,
	);

	console.log('\n=== 7b. 题库接口：写要登录，读**对所有人开放** ===');
	// 两个**写**接口（导入 / 改答案 / 删题）写在 middleware.ts 的 GUARDED_QUIZ 里，
	// 且各自内部还有一道 requireAdmin。未登录打过去必须是 401——
	// **在碰到库之前**就返回，所以下面这两条不会写任何东西。
	const anonEdit = await post('/api/quiz/admin/edit', { action: 'save', id: 'x', answer: 'y' });
	ok('未登录 POST /api/quiz/admin/edit → 401', anonEdit.status === 401, '实际 ' + anonEdit.status);
	const anonImport = await post('/api/quiz/admin/import', {
		mode: 'single',
		subject: 'a',
		kind: 'b',
		question: 'c',
	});
	ok('未登录 POST /api/quiz/admin/import → 401', anonImport.status === 401, '实际 ' + anonImport.status);

	// ★ 反向断言，别删：**读**的那几条是刷题页/总览给访客用的，未登录必须能用。
	// 2026-09-25 起总览对所有人开放（原来那条 /api/quiz/admin/list 就是它，已经删了）。
	// 中间件的守卫要是图省事写成 /^\/api\/quiz\//，访客的刷题页和总览会当场全挂，
	// 而上面那两条 401 还照样是绿的——只有下面这几条能抓到。
	const anonNext = await post('/api/quiz/next', {});
	ok('未登录也能抽题（公开接口没被误锁）', anonNext.status === 200, '实际 ' + anonNext.status);
	const anonList = await get('/api/quiz/list');
	ok('未登录 GET /api/quiz/list → 200（总览公开）', anonList.status === 200, '实际 ' + anonList.status);
	const anonListBody = await anonList.json();
	ok('未登录拿到的列表里有题', Array.isArray(anonListBody.rows) && anonListBody.rows.length > 0, JSON.stringify(anonListBody.total));
	// 原路已经退休，不该再是一条能用的第二条读路径。
	// ⚠️ 必须**带着登录态**问：那条路径还在 GUARDED_QUIZ 里，未登录会被中间件挡成 401
	// ——拿 401 当「路由没了」的证据是假绿，路由在不在根本没被问到。
	const goneList = await get('/api/quiz/admin/list', cookie);
	ok('已经删掉的 /api/quiz/admin/list → 404（登录后也摸不到）', goneList.status === 404, '实际 ' + goneList.status);
	const anonItem = await post('/api/quiz/item', { id: '不存在的题' });
	ok('未登录 POST /api/quiz/item → 404（够得着，只是没这道题）', anonItem.status === 404, '实际 ' + anonItem.status);

	console.log('\n=== 7c. 已登录：参数非法一律 400，而且是死在写库之前 ===');
	const badAction = await post(
		'/api/quiz/admin/edit',
		{ action: 'nope', id: 'x' },
		{ headers: { Cookie: cookie } },
	);
	ok('未知 action → 400', badAction.status === 400, '实际 ' + badAction.status);
	const noId = await post(
		'/api/quiz/admin/edit',
		{ action: 'save', answer: 'y' },
		{ headers: { Cookie: cookie } },
	);
	ok('save 缺 id → 400', noId.status === 400, '实际 ' + noId.status);
	const emptyAnswer = await post(
		'/api/quiz/admin/edit',
		{ action: 'save', id: 'x', answer: '   ' },
		{ headers: { Cookie: cookie } },
	);
	ok('save 空答案 → 400（空答案要走撤销那条路）', emptyAnswer.status === 400, '实际 ' + emptyAnswer.status);
	const missingId = await post(
		'/api/quiz/admin/edit',
		{ action: 'save', id: 'note::根本没这道题', answer: 'y' },
		{ headers: { Cookie: cookie } },
	);
	ok('save 一个不存在的 id → 404', missingId.status === 404, '实际 ' + missingId.status);
	const noSubject = await post(
		'/api/quiz/admin/import',
		{ mode: 'single', kind: 'b', question: 'c' },
		{ headers: { Cookie: cookie } },
	);
	ok('导入缺学科 → 400', noSubject.status === 400, '实际 ' + noSubject.status);
	// 章节也是必填：留空让新题落成「未分类」的话，下拉里会慢慢堆一批没主的题
	const noChapter = await post(
		'/api/quiz/admin/import',
		{ mode: 'single', subject: 'a', kind: 'b', question: 'c' },
		{ headers: { Cookie: cookie } },
	);
	ok('导入缺章节 → 400', noChapter.status === 400, '实际 ' + noChapter.status);
	const blankChapter = await post(
		'/api/quiz/admin/import',
		{ mode: 'single', subject: 'a', kind: 'b', chapter: '   ', question: 'c' },
		{ headers: { Cookie: cookie } },
	);
	ok('导入章节全空白 → 400', blankChapter.status === 400, '实际 ' + blankChapter.status);

	// action:'chapter' 的校验口径和 save 一样：字符串、trim 非空、≤50、无控制字符。
	// 这些全死在写库之前，id 是假的也无所谓。
	const chNoValue = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: 'x' },
		{ headers: { Cookie: cookie } },
	);
	ok('chapter 缺章节 → 400', chNoValue.status === 400, '实际 ' + chNoValue.status);
	const chBlank = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: 'x', chapter: '  ' },
		{ headers: { Cookie: cookie } },
	);
	ok('chapter 空章节 → 400（「取消分类」是另一件事）', chBlank.status === 400, '实际 ' + chBlank.status);
	const chLong = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: 'x', chapter: '章'.repeat(51) },
		{ headers: { Cookie: cookie } },
	);
	ok('chapter 超长 → 400', chLong.status === 400, '实际 ' + chLong.status);
	const chNewline = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: 'x', chapter: '第2章\n第3章' },
		{ headers: { Cookie: cookie } },
	);
	ok('chapter 带换行 → 400', chNewline.status === 400, '实际 ' + chNewline.status);
	const chMissing = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: 'note::根本没这道题', chapter: '第2章 数据表示和运算' },
		{ headers: { Cookie: cookie } },
	);
	ok('chapter 一个不存在的 id → 404', chMissing.status === 404, '实际 ' + chMissing.status);
	const noHeading = await post(
		'/api/quiz/admin/import',
		{ mode: 'bulk', subject: 'a', kind: 'b', text: '这里一个三级标题都没有' },
		{ headers: { Cookie: cookie } },
	);
	ok('批量导入没切出题 → 400', noHeading.status === 400, '实际 ' + noHeading.status);

	// —— 从这里开始真的往**临时库**里写（DATA_DIR 指向 mkdtemp，碰不到 data/quiz.db）——
	console.log('\n=== 7d. 导入 → 筛没答案 → 填答案：真走一遍 ===');
	const SUBJ = '测试学科（临时库）';
	const KIND = '测试题型';
	const CH = '测试章节（临时库）';
	const Q = '这是一道测试用的题，只导入题目不给答案';
	const q = encodeURIComponent(SUBJ);
	const c = encodeURIComponent(CH);

	const imp = await post(
		'/api/quiz/admin/import',
		{ mode: 'single', subject: SUBJ, kind: KIND, chapter: CH, question: Q },
		{ headers: { Cookie: cookie } },
	);
	ok('导入一道没有答案的题 → 200', imp.status === 200, '实际 ' + imp.status);
	const impJson = await imp.json();
	ok('返回导入 1 题', impJson.imported === 1, JSON.stringify(impJson));

	const listUn = async () =>
		(await (await get(`/api/quiz/list?state=unanswered&subject=${q}`, cookie)).json()).rows;
	const listAns = async () =>
		(await (await get(`/api/quiz/list?state=answered&subject=${q}`, cookie)).json()).rows;
	const find = (rows) => rows.find((r) => r.question === Q);

	const row = find(await listUn());
	ok('「只看没答案」筛得到它', !!row, JSON.stringify((await listUn()).map((r) => r.question)));
	ok('它标着没答案', row?.ready === 0);
	ok('它的 origin 是 manual', row?.origin === 'manual');
	ok('它还不算「我填的」', row?.mine === 0);
	ok('「只看已填」里没有它', !find(await listAns()));

	// ★ 这一批盯的是 2026-09-25 那个产品要求：**没答案的题也能出现在刷题和总览里**。
	// 现在这个学科下只有这一道题、而它没答案——还抽得出来，就说明
	// drawQuestion 里那个 `WHERE ready = 1` 是真的去掉了（服务端那一半）。
	const drawTodo = await post('/api/quiz/next', { subject: SUBJ });
	ok('没答案的题也抽得到（公开接口，未登录）', drawTodo.status === 200, '实际 ' + drawTodo.status);
	const drawTodoJson = await drawTodo.json();
	ok('抽到的正是那道没答案的题', drawTodoJson.question?.id === row.id, JSON.stringify(drawTodoJson.question?.id));
	// 抽题接口**不带 ready**（它只回题干），页面是靠 /api/quiz/answer 那一份
	// 决定「框里放 HTML」还是「留空框 + 框外提示」的。这条盯着别再往它上面挂。
	ok('抽题响应里没有 ready 字段', drawTodoJson.question?.ready === undefined);

	// 总览里点开它：ready 0 + **空** answerHtml
	//（不发 `> **待补充**` 那个占位符的渲染结果，否则框里会冒出一个引用块）
	const itemTodo = await post('/api/quiz/item', { id: row.id });
	ok('未登录也能点开总览里的一道题', itemTodo.status === 200, '实际 ' + itemTodo.status);
	const itemTodoJson = await itemTodo.json();
	ok('它标着 ready: 0', itemTodoJson.ready === 0, JSON.stringify(itemTodoJson.ready));
	ok(
		'答案 HTML 是空串（前端据此留空框 + 框外提示）',
		itemTodoJson.answerHtml === '',
		JSON.stringify(itemTodoJson.answerHtml),
	);
	ok('手工导入的题没有出处（url 为 null）', itemTodoJson.source?.url === null, JSON.stringify(itemTodoJson.source));
	ok('缺 id → 400', (await post('/api/quiz/item', {})).status === 400);
	ok('id 太长 → 400', (await post('/api/quiz/item', { id: 'x'.repeat(5000) })).status === 400);
	// 章节：导入时填的那一份要落到行上，而且能按它筛回来
	ok('列表行带回了章节', row?.chapter === CH, JSON.stringify(row?.chapter));
	const byChapter = await (
		await get(`/api/quiz/list?chapter=${c}`, cookie)
	).json();
	ok('能按章节筛到它', byChapter.rows.some((r) => r.question === Q));
	ok(
		'按章节筛出来的每一行都是这一章',
		byChapter.rows.every((r) => r.chapter === CH),
		JSON.stringify(byChapter.rows.map((r) => r.chapter)),
	);
	ok(
		'列表响应里带着章节 facet（侧边栏下拉就靠它）',
		Array.isArray(byChapter.chapters) && byChapter.chapters.some((f) => f.name === CH),
		JSON.stringify(byChapter.chapters),
	);
	// 筛一个没人用过的章节名应该是空列表，不是错误
	const noSuchChapter = await (
		await get('/api/quiz/list?chapter=' + encodeURIComponent('根本没这一章'), cookie)
	).json();
	ok('筛不存在的章节 → 空列表（不是 500）', noSuchChapter.rows?.length === 0, JSON.stringify(noSuchChapter.rows?.length));

	const save = await post(
		'/api/quiz/admin/edit',
		{ action: 'save', id: row.id, answer: '我补上的答案' },
		{ headers: { Cookie: cookie } },
	);
	ok('填答案 → 200', save.status === 200, '实际 ' + save.status);
	ok('填完就不在「没答案」那一档了', !find(await listUn()));
	const answered = find(await listAns());
	ok('转到「已填」那一档了', !!answered);
	ok('列表带回了答案全文（编辑器要预填）', answered?.manual_answer === '我补上的答案');
	// 同一道题，填完之后总览里点开就该有渲染好的答案了
	const itemDone = await post('/api/quiz/item', { id: row.id });
	const itemDoneJson = await itemDone.json();
	ok('填完之后 ready 变成 1', itemDoneJson.ready === 1, JSON.stringify(itemDoneJson.ready));
	ok(
		'答案 HTML 渲染出来了（总览里看到的是填进去的那份）',
		typeof itemDoneJson.answerHtml === 'string' && itemDoneJson.answerHtml.includes('我补上的答案'),
		JSON.stringify(itemDoneJson.answerHtml),
	);
	// 补完答案它就 ready=1 了，于是能被**公开**的抽题接口按章节抽到。
	// 这一条同时验两件事：/api/quiz/next 认 chapter 参数、卡片要用的 chapter 字段带得出来。
	// （抽题是随机的，但现在这一章里只有这一道 ready 的题，所以结果唯一。）
	const nextCh = await post('/api/quiz/next', { chapter: CH }, { headers: { Cookie: cookie } });
	ok('公开抽题接口认 chapter（没被误锁）', nextCh.status === 200, '实际 ' + nextCh.status);
	const nextChJson = await nextCh.json();
	ok('按章节抽到的就是这一章那一道', nextChJson.question?.id === row.id, JSON.stringify(nextChJson.question?.id));
	ok('响应里带着章节（卡片徽章要涂它）', nextChJson.question?.chapter === CH, JSON.stringify(nextChJson.question?.chapter));
	ok(
		'抽题响应也带着章节 facet',
		Array.isArray(nextChJson.chapters) && nextChJson.chapters.some((f) => f.name === CH),
		JSON.stringify(nextChJson.chapters),
	);

	console.log('\n=== 7d2. 批量导入：`++标题` 和 `### 标题` 一样能用 ===');
	// 站里手写笔记的习惯是 `++题目`（`++` 后面不跟空格）。改写发生在**切分之前**
	// （quiz-extract.ts 的 normalizePastedHeadings），切分器仍然只有 splitQuestions
	// 一个——所以「粘进题库」和「写进笔记」对同一段文字仍然给出同样的题。
	const BULK = [
		'++粘进来的第一题',
		'答案一',
		'',
		'```c',
		'++i; // 这在代码块里，是内容不是标题',
		'```',
		'',
		'### 粘进来的第二题',
		'答案二',
	].join('\n');
	const bulk = await post(
		'/api/quiz/admin/import',
		{ mode: 'bulk', subject: SUBJ, kind: KIND, chapter: CH, text: BULK },
		{ headers: { Cookie: cookie } },
	);
	ok('批量导入（混用 ++ 和 ###）→ 200', bulk.status === 200, '实际 ' + bulk.status);
	const bulkJson = await bulk.json();
	// 3 就是没做围栏感知：代码块里那行 `++i` 会被切出一道题
	ok('切出 2 题（代码块里的 ++i 没被当标题）', bulkJson.imported === 2, JSON.stringify(bulkJson));
	const bulkAns = await listAns();
	ok('++ 起头的那道进来了', !!bulkAns.find((r) => r.question === '粘进来的第一题'));
	ok('### 起头的那道也进来了', !!bulkAns.find((r) => r.question === '粘进来的第二题'));
	ok(
		'代码块那行没变成一道题',
		!bulkAns.some((r) => r.question.includes('++i')),
		JSON.stringify(bulkAns.map((r) => r.question).filter((n) => n.includes('i'))),
	);
	// `++` 单独一行（后面没有内容）不算标题——不然粘一段 diff 就满地是题
	const lonePlus = await post(
		'/api/quiz/admin/import',
		{ mode: 'bulk', subject: SUBJ, kind: KIND, chapter: CH, text: '++\n光一个加号' },
		{ headers: { Cookie: cookie } },
	);
	ok('光一个 `++` 不算标题 → 400', lonePlus.status === 400, '实际 ' + lonePlus.status);

	// 单个 `+` 是手写时的另一种漏写。规则要卡在两件事中间：
	// `+标题`（没空格）算标题，`+ 项目`（有空格）是 Markdown 的无序列表、不算。
	const singlePlus = await post(
		'/api/quiz/admin/import',
		{
			mode: 'bulk',
			subject: SUBJ,
			kind: KIND,
			chapter: CH,
			text: '+单个加号的题\n答案甲\n\n+ 这是无序列表项，不是标题\n答案乙',
		},
		{ headers: { Cookie: cookie } },
	);
	ok('单 `+` 那批导入 → 200', singlePlus.status === 200, '实际 ' + singlePlus.status);
	const spAns = await listAns();
	ok('`+标题` 算标题', !!spAns.find((r) => r.question === '单个加号的题'));
	ok(
		'`+ 列表项`（带空格）不算标题',
		!spAns.some((r) => r.question.startsWith('这是无序列表项')),
		JSON.stringify(spAns.map((r) => r.question)),
	);
	// 它应该被当成**上一题的答案正文**留在那儿，而不是凭空多一道题
	const spRow = spAns.find((r) => r.question === '单个加号的题');
	ok(
		'列表项那行落进了上一题的答案里',
		!!spRow?.answer?.includes('这是无序列表项'),
		'答案 = ' + JSON.stringify(spRow?.answer),
	);

	console.log('\n=== 7d3. 筛选下拉的候选项按**学科**分（为加操作系统做准备）===');
	// 2026-09-25 用户指出的事：章节和题型都是「一个学科一套」的东西。机组有
	// 「第3章 存储系统」，操作系统会有「第3章 进程管理」，两者共用同一张 questions
	// 表、同一个 chapter 列——facets 不跟 subject 限定的话，学科筛到操作系统，
	// 章节下拉里还列着机组的七章，选哪个都是空列表。
	//
	// 这一节**全部用自己的两个合成学科**，不去断言真实笔记里那七章叫什么
	// （那属于「拿真实内容当断言依据」的滑坡，笔记一改测试就红）。
	const OS_SUBJ = '测试学科二（临时库）';
	const osQ = encodeURIComponent(OS_SUBJ);
	const CH9 = '第9章 冒烟九';
	const CH10 = '第10章 冒烟十';
	// 汉字数字那一套：操作系统那批题用的就是它（`第一章：操作系统概述`）。
	// 一 / 十二 / 二十 三个把「个位 / 十在头 / 十在后」三种拆法都覆盖了。
	const CH1 = '第一章：冒烟一';
	const CH12 = '第十二章：冒烟十二';
	const CH20 = '第二十章：冒烟二十';
	const NO_CH = '未分类';
	for (const [question, chapter] of [
		['冒烟第九题', CH9],
		['冒烟第十题', CH10],
		['冒烟第一章题', CH1],
		['冒烟第十二章题', CH12],
		['冒烟第二十章题', CH20],
		['冒烟未归章题', NO_CH],
	]) {
		const r = await post(
			'/api/quiz/admin/import',
			{ mode: 'single', subject: OS_SUBJ, kind: KIND, chapter, question },
			{ headers: { Cookie: cookie } },
		);
		ok(`导入「${chapter}」那道 → 200`, r.status === 200, '实际 ' + r.status);
	}

	const osFacets = await (await get(`/api/quiz/list?subject=${osQ}`, cookie)).json();
	const osChapters = osFacets.chapters.map((f) => f.name);
	ok(
		'学科二的章节就是它自己那 5 章 + 未分类，按序号排',
		JSON.stringify(osChapters) === JSON.stringify([CH1, CH9, CH10, CH12, CH20, NO_CH]),
		JSON.stringify(osChapters),
	);
	// 排序盯着 chapterRank：按字符串排的话「第10章」会插到「第9章」前面（逐位比 '1' < '9'），
	// 机组七章看不出来，操作系统那种十几章的书立刻乱套。
	ok('「第10章」排在「第9章」后面（按数字排，不是按字符串）', osChapters.indexOf(CH9) < osChapters.indexOf(CH10));
	// 汉字数字是另一套写法（操作系统那批用的就是它），得单独认
	ok('第一章 排在最前（汉字数字按数值排）', osChapters.indexOf(CH1) === 0, JSON.stringify(osChapters));
	ok('「第十二章」= 12，排在第10章后面', osChapters.indexOf(CH10) < osChapters.indexOf(CH12));
	ok('「第二十章」= 20，排在第十二章后面', osChapters.indexOf(CH12) < osChapters.indexOf(CH20));
	// 认不出「第N章」这个形状的排最后——「未分类」从原来的第一个挪到了最后一个
	ok('认不出「第N章」的排在最后', osChapters.indexOf(NO_CH) === osChapters.length - 1);
	ok('学科一那一章不出现在学科二的章节里', !osChapters.includes(CH), JSON.stringify(osChapters));
	ok(
		'题型也跟着学科走（这里只有冒烟题型，机组的三种都不列）',
		JSON.stringify(osFacets.kinds.map((f) => f.name)) === JSON.stringify([KIND]),
		JSON.stringify(osFacets.kinds.map((f) => f.name)),
	);
	// subjects 这一份反过来**永远不带筛选**：拿它去筛「有哪些学科」，
	// 选了一个学科就再也换不回别的了。所以筛着学科二也要看得见学科一。
	ok(
		'subjects 不受当前筛选影响（不然换不回别的学科）',
		osFacets.subjects.some((f) => f.name === SUBJ) && osFacets.subjects.some((f) => f.name === OS_SUBJ),
		JSON.stringify(osFacets.subjects.map((f) => f.name)),
	);

	// 反方向：学科一的 facets 里也只有它自己那一章、那一型
	const subjAFacets = await (await get(`/api/quiz/list?subject=${q}`, cookie)).json();
	ok(
		'学科一的章节就只有它自己那一章',
		JSON.stringify(subjAFacets.chapters.map((f) => f.name)) === JSON.stringify([CH]),
		JSON.stringify(subjAFacets.chapters.map((f) => f.name)),
	);
	ok(
		'学科一的题型就只有它自己那一型',
		JSON.stringify(subjAFacets.kinds.map((f) => f.name)) === JSON.stringify([KIND]),
		JSON.stringify(subjAFacets.kinds.map((f) => f.name)),
	);
	// 「全部」这一档要靠不筛学科时的那份 facets，两个学科的章节都得在里面
	const allFacets = await (await get('/api/quiz/list', cookie)).json();
	ok(
		'不筛学科时章节是全部（下拉的「全部」靠它）',
		allFacets.chapters.some((f) => f.name === CH) && allFacets.chapters.some((f) => f.name === CH10),
		JSON.stringify(allFacets.chapters.map((f) => f.name)),
	);

	console.log('\n=== 7e. ★回归重点：手工导入的题必须活过一次全量重同步 ★===');
	// 同步里有**三处无条件 DELETE**（quiz-db.ts 的 runSync）。手工导入的题不属于任何
	// 笔记，那三处只要少写一个 `origin = 'note'` 限定，它下一次同步就被清掉了——
	// 而且是在后台悄无声息地清掉，页面上只会发现「我导的题没了」。
	// 强制全量重同步：删掉 meta 里那行指纹，下一次请求就认为「笔记全变了」。
	const { DatabaseSync } = await import('node:sqlite');
	const db = new DatabaseSync(path.join(tmp, 'quiz.db'));
	db.prepare("DELETE FROM meta WHERE k = 'sync_fingerprint'").run();
	const fingerprintGone = !db.prepare("SELECT v FROM meta WHERE k = 'sync_fingerprint'").get();
	ok('指纹已删掉（下次请求会全量重同步）', fingerprintGone);

	// 随便打一个会读库的接口，触发那次同步
	const afterResync = await (await get(`/api/quiz/list?subject=${q}`, cookie)).json();
	ok(
		'重同步确实跑过了（指纹被重新写上）',
		!!db.prepare("SELECT v FROM meta WHERE k = 'sync_fingerprint'").get(),
	);
	// 这次同步会把 src/content/notes/*.md 全部重新灌一遍，所以笔记派生的题应该有一大堆
	const totalAfter = (await (await get('/api/quiz/list', cookie)).json()).total;
	ok('笔记派生的题被重新灌进去了（同步真的干活了）', totalAfter > 1, 'total=' + totalAfter);

	const survived = find((await listAns()));
	ok('手工导入的题**活下来了**', !!survived, '重同步后它没了');
	ok('我填的答案也还在', survived?.manual_answer === '我补上的答案');
	ok('它依然算「我填的」', survived?.mine === 1);
	ok('它依然可刷（ready 1）', survived?.ready === 1);
	ok('章节也没被同步冲掉', survived?.chapter === CH, JSON.stringify(survived?.chapter));

	console.log('\n=== 7e2. ★另一半：**派生的**题被同步重写时，人工定的章节也不能被冲掉 ★===');
	// 7e 盯的是「手工导入的题别被那三处 DELETE 清掉」，这一条盯的是另半个洞：
	// UPSERT 的 SET 里绝不能出现 chapter。
	// 同步会拿笔记里的 subject / kind / question / answer 覆写派生行，而**笔记里根本没有
	// 「章节」这个字段**——它一旦被写进 SET，每次同步都会把人工分的章抹成「未分类」，
	// 而且悄无声息：页面上只表现为「我明明分好的章节变回去了」。
	const derivedRow = (await (await get('/api/quiz/list', cookie)).json()).rows.find(
		(r) => r.origin === 'note',
	);
	ok('列表里有笔记派生的题可以用来试', !!derivedRow, '一条 note 派生的题都没找到');
	const CH2 = '测试章节二（派生题用）';
	const setCh = await post(
		'/api/quiz/admin/edit',
		{ action: 'chapter', id: derivedRow.id, chapter: CH2 },
		{ headers: { Cookie: cookie } },
	);
	ok('给派生题定章节 → 200（章节对两种 origin 都有效）', setCh.status === 200, '实际 ' + setCh.status);
	const setChJson = await setCh.json();
	ok('响应里回带了新章节', setChJson.chapter === CH2, JSON.stringify(setChJson));

	// 再强制一次全量重同步：这一次同步一定会重新 UPSERT 这一行（它就是笔记派生的）
	db.prepare("DELETE FROM meta WHERE k = 'sync_fingerprint'").run();
	const beforeRe = db.prepare('SELECT chapter FROM questions WHERE id = ?').get(derivedRow.id);
	ok('改完库里就是新章节', beforeRe?.chapter === CH2, JSON.stringify(beforeRe));
	await get('/api/quiz/list', cookie); // 随便打一个读库接口，触发那次同步
	const afterRe = db.prepare('SELECT chapter FROM questions WHERE id = ?').get(derivedRow.id);
	ok(
		'全量重同步后章节还在（UPSERT 的 SET 里没有 chapter）',
		afterRe?.chapter === CH2,
		JSON.stringify(afterRe),
	);
	ok(
		'第二次重同步也确实跑了',
		!!db.prepare("SELECT v FROM meta WHERE k = 'sync_fingerprint'").get(),
	);

	console.log('\n=== 7f. 撤销我填的答案 → 退回笔记原文 ===');
	const rev = await post(
		'/api/quiz/admin/edit',
		{ action: 'revert', id: row.id },
		{ headers: { Cookie: cookie } },
	);
	ok('撤销 → 200', rev.status === 200, '实际 ' + rev.status);
	const back = find(await listUn());
	ok('撤销后又回到「没答案」那一档', !!back, '撤销后它没回来');
	ok('「我填的」标记清掉了', back?.mine === 0);

	console.log('\n=== 7g. 删除：只对导入的题有效，派生的拒绝 ===');
	// 派生的题删了下次同步还会回来，所以服务端直接拒绝——免得给人「删掉了」的错觉
	const derived = (await (await get('/api/quiz/list', cookie)).json()).rows.find(
		(r) => r.origin === 'note',
	);
	ok('列表里有笔记派生的题可以用来试', !!derived);
	const delDerived = await post(
		'/api/quiz/admin/edit',
		{ action: 'delete', id: derived.id },
		{ headers: { Cookie: cookie } },
	);
	ok(
		'删派生题 → 400 并说明理由',
		delDerived.status === 400,
		'实际 ' + delDerived.status,
	);
	const derivedText = await delDerived.text();
	ok('理由里点明了要去改笔记', derivedText.includes('笔记'), derivedText);

	const del = await post(
		'/api/quiz/admin/edit',
		{ action: 'delete', id: row.id },
		{ headers: { Cookie: cookie } },
	);
	ok('删导入的题 → 200', del.status === 200, '实际 ' + del.status);
	const gone = !(await listUn()).some((r) => r.id === row.id);
	ok('删完就查不到了', gone);
	db.close();

	console.log('\n=== 8. 退出登录：会话立刻失效 ===');
	const logout = await post('/api/auth/logout', {}, { headers: { Cookie: cookie } });
	ok('退出 → 200', logout.status === 200, '实际 ' + logout.status);
	const afterLogout = await get('/api/content/meta?collection=blog', cookie);
	ok('用刚失效的 cookie 打写接口 → 401', afterLogout.status === 401, '实际 ' + afterLogout.status);
	const me2 = await (await get('/api/auth/me', cookie)).json();
	ok('me → authed:false', me2.authed === false);

	console.log('\n=== 9. 连续失败会锁定（这一节必须放最后） ===');
	let locked = null;
	for (let i = 1; i <= 5; i++) {
		const r = await post('/api/auth/login', { name: ACCOUNT, password: 'wrong-' + i });
		if (r.status === 429) locked = i;
	}
	ok('连续错 5 次之内触发了锁定', locked !== null && locked <= 5, 'locked=' + locked);
	const stillLocked = await post('/api/auth/login', { name: ACCOUNT, password: PASSWORD });
	ok(
		'锁定期间**正确口令也进不去**（说明锁的是来源不是口令）',
		stillLocked.status === 429,
		'实际 ' + stillLocked.status,
	);
	const retryAfter = stillLocked.headers.get('retry-after');
	ok('给了 Retry-After 头', !!retryAfter && Number(retryAfter) > 0, String(retryAfter));
} catch (err) {
	fail++;
	console.error('\n✗ 测试中断：' + (err && err.message ? err.message : err));
	if (serverLog) console.error('服务端输出：\n' + serverLog.slice(0, 2000));
} finally {
	cleanup();
}

// —— 收尾核对：整个测试过程不许碰真实数据 ——
console.log('\n=== 10. 没有副作用 ===');
const contentAfter = snapshot(CONTENT);
const dataAfter = snapshot(path.join(ROOT, 'data'));
ok('src/content 一个字节没变', contentAfter === contentBefore);
ok('仓库里的 data/ 没被碰过', dataAfter === dataBefore);

console.log('\n────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
