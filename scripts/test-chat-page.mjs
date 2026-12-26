// 聊天页（Agent + 侧边栏）的真跑验证。
//
// 拿构建产物 dist/client/chat/index.html 喂给 jsdom，桩掉后端接口，真的提交 / 点击。
// 验的是：
//   · 新请求协议（message + threadId + visitorId + regenerate，而不是整段 messages）
//   · SSE 里 Agent 工具事件的处理、思考框文案、历史回显
//   · 侧边栏：新对话 / 对话列表 / 切换 / 重命名 / 插件按钮
//
// 需要先 `npm run build`（要那份产物）。跑：npm run test

import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const PAGE = new URL('../dist/client/chat/index.html', import.meta.url);
if (!fs.existsSync(PAGE)) {
	console.error('✗ 找不到 ' + PAGE.pathname);
	console.error('  先跑一次 `npm run build`，这个脚本验的是构建产物而不是源码。');
	process.exit(1);
}
const HTML = fs.readFileSync(PAGE, 'utf8');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) {
	const start = Date.now();
	for (;;) {
		let v;
		try {
			v = fn();
		} catch {
			v = false;
		}
		if (v) return v;
		if (Date.now() - start > timeout) throw new Error('waitFor 超时');
		await sleep(15);
	}
}

const enc = new TextEncoder();
function sseResponse(frames, delay = 0) {
	const stream = new ReadableStream({
		async start(controller) {
			for (const frame of frames) {
				if (delay) await sleep(delay);
				controller.enqueue(enc.encode(frame));
			}
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream' },
	});
}
const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const jsonResp = (obj, status = 200) =>
	new Response(JSON.stringify(obj), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});

// 桩后端的内存状态：对话表 + 历史记录表
const server = {
	conversations: [],
	messages: {}, // id -> [{role, content}]
	chatCalls: [],
	patchCalls: [],
};

function findConv(id) {
	return server.conversations.find((c) => c.id === id);
}
function derive(text) {
	const clean = String(text || '').replace(/\s+/g, ' ').trim();
	return clean.length > 24 ? clean.slice(0, 24) + '…' : clean;
}

let mode = 'normal';

const dom = new JSDOM(HTML, {
	url: 'http://localhost/chat/',
	runScripts: 'dangerously',
	pretendToBeVisual: true,
	beforeParse(window) {
		window.TextEncoder = TextEncoder;
		window.TextDecoder = TextDecoder;
		window.ReadableStream = ReadableStream;
		window.Response = Response;
		window.Headers = Headers;
		if (!window.AbortController) window.AbortController = globalThis.AbortController;
		window.fetch = async (url, init = {}) => {
			const u = String(url);
			const method = (init.method || 'GET').toUpperCase();

			if (u.includes('/api/auth/me')) return jsonResp({ authed: false });

			if (u.startsWith('/api/chat/conversations')) {
				const parsed = new URL(u, 'http://localhost');
				if (method === 'GET') {
					return jsonResp({ conversations: server.conversations.slice() });
				}
				const body = JSON.parse(init.body);
				if (method === 'POST') {
					let conv = findConv(body.id);
					if (!conv) {
						conv = {
							id: body.id,
							title: body.title || '新对话',
							createdAt: Date.now(),
							updatedAt: Date.now(),
						};
						server.conversations.push(conv);
						server.messages[conv.id] = [];
					}
					return jsonResp({ conversation: conv, created: true });
				}
				if (method === 'PATCH') {
					const conv = findConv(body.id);
					if (!conv) return jsonResp({ error: '不存在' }, 404);
					server.patchCalls.push(body);
					conv.title = body.title;
					conv.updatedAt = Date.now();
					return jsonResp({ conversation: { ...conv } });
				}
			}

			if (u.startsWith('/api/chat/history')) {
				const parsed = new URL(u, 'http://localhost');
				const id = parsed.searchParams.get('id');
				return jsonResp({ messages: server.messages[id] || [] });
			}

			if (u === '/api/chat' || u.endsWith('/api/chat')) {
				const body = JSON.parse(init.body);
				server.chatCalls.push(body);
				let conv = findConv(body.threadId);
				if (!conv) {
					conv = {
						id: body.threadId,
						title: '新对话',
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					server.conversations.push(conv);
					server.messages[conv.id] = [];
				}
				const msgs = server.messages[conv.id] || (server.messages[conv.id] = []);
				const answer = mode === 'regen' ? '重生成的回答' : '答案来自 **RAG**';
				if (!body.regenerate) {
					msgs.push({ role: 'user', content: body.message });
					if (!conv.title || conv.title === '新对话') conv.title = derive(body.message);
				} else if (msgs.length && msgs[msgs.length - 1].role === 'assistant') {
					msgs.pop();
				}
				msgs.push({ role: 'assistant', content: answer });
				conv.updatedAt = Date.now();

				if (mode === 'regen') {
					return sseResponse([
						frame({ choices: [{ delta: { content: answer } }] }),
						frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
						'data: [DONE]\n\n',
					]);
				}
				return sseResponse(
					[
						frame({ type: 'tool_start', name: 'search_knowledge' }),
						frame({ choices: [{ delta: { reasoning_content: '正在检索' } }] }),
						frame({ type: 'tool_end', name: 'search_knowledge' }),
						frame({ choices: [{ delta: { content: answer } }] }),
						frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
						'data: [DONE]\n\n',
					],
					40,
				);
			}
			throw new Error('unexpected fetch: ' + u);
		};
	},
});

const { window } = dom;
const { document } = window;
const convItems = () => [...document.querySelectorAll('#chat-conv-list .chat-conv-item')];

async function run() {
	console.log('=== 1. 侧边栏初始状态：首次进入自动建一条对话 ===');
	await waitFor(() => convItems().length === 1);
	ok('有新对话按钮', !!document.getElementById('chat-new'));
	ok('有插件按钮', !!document.getElementById('chat-plugins'));
	ok('侧边栏列表渲染出一条对话', convItems().length === 1);
	ok('初始对话处于选中态', convItems()[0].classList.contains('is-active'));
	ok('初始对话标题是新对话', (convItems()[0].querySelector('.chat-conv-title')?.textContent || '') === '新对话');
	const initialThread = window.localStorage.getItem('zyjs-chat-thread');
	ok('初始生成并持久化了 threadId', /^t-[A-Za-z0-9_-]{8,100}$/.test(initialThread || ''));
	ok('生成并持久化了 visitorId', /^v-[A-Za-z0-9_-]{8,100}$/.test(window.localStorage.getItem('zyjs-chat-visitor') || ''));

	console.log('\n=== 2. 首次发送：请求协议 + Agent 工具状态 + 自动标题 ===');
	const input = document.getElementById('chat-input');
	const form = document.getElementById('chat-form');
	input.value = '博客里讲了什么？';
	form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

	await waitFor(() => server.chatCalls.length === 1);
	const body = server.chatCalls[0];
	ok('发的是 message 而不是整段 messages', typeof body.message === 'string' && body.message === '博客里讲了什么？' && !('messages' in body));
	ok('带上了 threadId', body.threadId === initialThread);
	ok('带上了 visitorId', /^v-/.test(body.visitorId || ''));
	ok('首次发不是 regenerate', body.regenerate === false);

	await waitFor(() => (document.querySelector('.chat-think')?.textContent || '').includes('检索博客知识库'));
	ok('tool_start 时思考框显示工具名', (document.querySelector('.chat-think')?.textContent || '').includes('检索博客知识库'));
	ok('流式期间有 is-streaming 类', !!document.querySelector('.chat-msg--ai.is-streaming'));

	await waitFor(() => (document.querySelector('.chat-msg--ai .chat-md')?.textContent || '').includes('答案来自 **RAG**'));
	ok('正文流式渲染到 .chat-md', (document.querySelector('.chat-msg--ai .chat-md').textContent || '').includes('答案来自 **RAG**'));
	ok('保留旧的类名抓手（chat-msg / chat-msg--user / chat-msg--ai）', !!document.querySelector('.chat-msg.chat-msg--user') && !!document.querySelector('.chat-msg.chat-msg--ai'));

	await waitFor(() => !document.querySelector('.chat-msg--ai.is-streaming'));
	await waitFor(() => document.querySelector('.chat-actions'));
	await waitFor(() => (convItems()[0]?.querySelector('.chat-conv-title')?.textContent || '') === '博客里讲了什么？');
	ok('首条消息后侧边栏自动生成标题', convItems()[0].querySelector('.chat-conv-title').textContent === '博客里讲了什么？');
	ok('时间显示为相对时间', /(刚刚|分钟前|小时前|天前|月)/.test(convItems()[0].querySelector('.chat-conv-time')?.textContent || ''));
	const saved = JSON.parse(window.localStorage.getItem('zyjs-chat-history') || '[]');
	ok('一轮结束后历史写进 localStorage', saved.length === 2 && saved[0].role === 'user' && saved[1].content.includes('答案来自'));

	console.log('\n=== 3. 新建对话 ===');
	document.getElementById('chat-new').click();
	await waitFor(() => convItems().length === 2);
	await waitFor(() => window.localStorage.getItem('zyjs-chat-thread') !== initialThread);
	const secondThread = window.localStorage.getItem('zyjs-chat-thread');
	ok('新对话换了 threadId', secondThread !== initialThread);
	ok('新对话出现在列表且选中', convItems().some((li) => li.classList.contains('is-active') && li.getAttribute('data-id') === secondThread));
	ok('消息区被清空、空状态露出', document.querySelectorAll('.chat-msg').length === 0 && !document.getElementById('chat-empty').hasAttribute('hidden'));
	ok('后端 conversations 表里有两条', server.conversations.length === 2);

	console.log('\n=== 4. 切换回旧对话：历史回显 ===');
	const oldItem = convItems().find((li) => li.getAttribute('data-id') === initialThread);
	oldItem.querySelector('.chat-conv-open').click();
	await waitFor(() => window.localStorage.getItem('zyjs-chat-thread') === initialThread);
	await waitFor(() => (document.querySelector('.chat-msg--ai .chat-md')?.textContent || '').includes('答案来自 **RAG**'));
	ok('切换后从服务端历史回显消息', document.querySelectorAll('.chat-msg').length === 2);
	ok('旧对话重新成为选中态', convItems().find((li) => li.getAttribute('data-id') === initialThread).classList.contains('is-active'));

	console.log('\n=== 5. 对话重命名 ===');
	const activeBefore = convItems().find((li) => li.getAttribute('data-id') === initialThread);
	activeBefore.querySelector('.chat-conv-rename').click();
	await waitFor(() => document.querySelector('.chat-conv-input'));
	const renameInput = document.querySelector('.chat-conv-input');
	renameInput.value = '我的新标题';
	renameInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
	await waitFor(() => server.patchCalls.length === 1);
	await waitFor(() => (convItems().find((li) => li.getAttribute('data-id') === initialThread)?.querySelector('.chat-conv-title')?.textContent || '') === '我的新标题');
	ok('重命名发出 PATCH', server.patchCalls[0].id === initialThread && server.patchCalls[0].title === '我的新标题');
	ok('列表显示新标题', findConv(initialThread).title === '我的新标题');
	ok('后端对话表标题已更新', server.conversations.find((c) => c.id === initialThread).title === '我的新标题');

	console.log('\n=== 6. 重新生成：regenerate 标记 ===');
	mode = 'regen';
	const regenBtn = [...document.querySelectorAll('.chat-actions .chat-action')].find((b) => b.textContent.includes('重新生成'));
	ok('最后一条助手消息带重新生成按钮', !!regenBtn);
	regenBtn.click();
	await waitFor(() => server.chatCalls.length === 2);
	ok('第二次请求 regenerate=true', server.chatCalls[1].regenerate === true && server.chatCalls[1].threadId === initialThread);
	await waitFor(() => (document.querySelector('.chat-msg--ai .chat-md')?.textContent || '').includes('重生成的回答'));

	console.log('\n=== 7. 插件按钮（暂不实现，只给提示） ===');
	const beforeCalls = server.chatCalls.length;
	document.getElementById('chat-plugins').click();
	await waitFor(() => (document.getElementById('chat-note')?.textContent || '').includes('插件'));
	ok('点插件显示暂未开放提示', (document.getElementById('chat-note').textContent || '').includes('插件功能暂未开放'));
	ok('点插件不触发聊天请求', server.chatCalls.length === beforeCalls);

	console.log('\n=== 8. 清空按钮：等于开一段新会话，旧对话留在列表 ===');
	document.getElementById('chat-clear').click();
	await waitFor(() => convItems().length === 3);
	ok('清空后 threadId 换了一份', window.localStorage.getItem('zyjs-chat-thread') !== initialThread);
	ok('清空后消息区为空', document.querySelectorAll('.chat-msg').length === 0);
	ok('旧对话仍然在侧边栏里', convItems().some((li) => li.getAttribute('data-id') === initialThread));
	ok('清空后空状态露出来', !document.getElementById('chat-empty').hasAttribute('hidden'));
}

try {
	await run();
} catch (err) {
	fail++;
	console.log('  ✗ 测试异常：' + (err && err.stack ? err.stack : err));
}

console.log('\n────────────────────────');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
