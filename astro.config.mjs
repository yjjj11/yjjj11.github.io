// @ts-check

import mdx from '@astrojs/mdx';
import node from '@astrojs/node';
import sitemap from '@astrojs/sitemap';
import vue from '@astrojs/vue';
import { defineConfig, fontProviders } from 'astro/config';

// 只有一种部署形态：Node adapter + /api/chat，永远在线。
// （2026-09-23 之前还支持一个「纯静态发 GitHub Pages」的目标，靠 BUILD_TARGET 切换；
//  站点搬家到自己服务器之后那个目标整个删掉了，连带 __SERVER_BUILD__ 那套构建期分支。）
//
// 2026-09-24：**两套构建合并成一套**。
//
// 以前是 `npm run build`（纯静态，公网）和 `npm run build:edit`（CONTENT_EDIT=1，本机编辑）
// 两条路。分开的**唯一**理由是那三个写接口没有任何鉴权，只能靠「只监听 127.0.0.1」
// 这条物理约束兜底——所以它们绝不能跟着公网构建上线。
//
// 现在这个约束没了，取而代之的是**登录**：接口常驻，但未登录一律 401
// （src/middleware.ts 守卫 + 每个路由内部的 requireAdmin 双保险）。
// 于是「编辑用哪套、公网用哪套」这个问题不再存在——只有一套，它就是公网那套。
//
// ⚠️ 由此而来的取舍，改之前先看清楚：
//   · 四个分区的详情页、三个列表页、首页**永远按请求渲染**，不再是静态文件，
//     也就不能再靠 CDN 缓存。实测每页多约 40ms（扫盘 9.3 + Shiki 29.2），可以忽略。
//   · 写接口**确实**暴露在公网上了。它的安全性从此完全等于「登录」的安全性。
//     站点是明文 http，密码是 4 位数字——这条链上最弱的一环不在代码里，在部署上。

// 按请求渲染的分区（详情页）。四个分区都能改正文。
const EDITABLE_SECTIONS = ['blog', 'projects', 'solutions', 'notes'];

// 可以在网页端**新建**内容的分区。项目页必填 github 链接和难度星级，手机上填很别扭，所以不给建。
// 这是 src/server/content-index.ts 里 CREATABLE 的副本：那边是整个白名单的单一来源，
// 但配置文件不能 import 它（那个模块要用 astro:config/server，在配置阶段还不存在）。改一处记得改两处。
const CREATABLE_SECTIONS = ['blog', 'notes', 'solutions'];

// 聊天 API。以前它只在 BUILD_TARGET=server 时注入，现在常驻。
/** @type {import('astro').AstroIntegration} */
const chatApiIntegration = {
	name: 'chat-api',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			injectRoute({ pattern: '/api/chat', entrypoint: './src/server/chat.ts' });
			// 侧边栏：对话列表（列 / 新建 / 重命名）与历史消息回显
			injectRoute({
				pattern: '/api/chat/conversations',
				entrypoint: './src/server/chat-conversations.ts',
			});
			injectRoute({ pattern: '/api/chat/history', entrypoint: './src/server/chat-history.ts' });
		},
	},
};

// 浏览量。自建的，不蒜子已经摘掉（原因见 src/server/views-db.ts 顶上那段）。
// 和聊天、题库那几条一样**常驻 + 公开**：每个访客的每次浏览都要计数，
// 而绝大多数访客没有账号。
/** @type {import('astro').AstroIntegration} */
const viewsApiIntegration = {
	name: 'views-api',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			injectRoute({ pattern: '/api/views', entrypoint: './src/server/views.ts' });
		},
	},
};

// 题库 / 刷题页那四个**公开**接口。和聊天一样**常驻**。
//
// **公开，不要求登录**（和 /api/content/* 的区别就在这儿）：刷题页和总览都是给访客用的，
// 而且这几个接口只读写自己的 data/quiz.db，碰不到 src/content/**——被滥用的后果
// 最多是把题库的计数搅了，不会动到磁盘上的文章。四个里只有 answer 会写（记一次会/不会），
// 写的是题库自己的两个计数器。
// 页面的题库是从笔记**派生**出来的，但这个派生只发生在服务端
// （src/server/quiz-extract.ts），笔记文件一个字节都不改。
/** @type {import('astro').AstroIntegration} */
const quizApiIntegration = {
	name: 'quiz-api',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			injectRoute({ pattern: '/api/quiz/next', entrypoint: './src/server/quiz-next.ts' });
			injectRoute({ pattern: '/api/quiz/answer', entrypoint: './src/server/quiz-answer.ts' });
			// 总览用的两条读接口。**总览对所有人开放**（2026-09-25），所以它们和上面两条一样
			// 是公开的：list 列题目，item 把点开的那一道的题干和答案渲染好。
			// 原来那条 /api/quiz/admin/list 就是 list 的前身，挪过来时把 requireAdmin 去掉了。
			injectRoute({ pattern: '/api/quiz/list', entrypoint: './src/server/quiz-list.ts' });
			injectRoute({ pattern: '/api/quiz/item', entrypoint: './src/server/quiz-item.ts' });
		},
	},
};

// 管理/编辑相关的一切：登录、正文写接口、以及那些必须按请求渲染的页面。
// **没有开关了**——这套东西现在是站点的一部分，不是某个构建的附加项。
/** @type {import('astro').AstroIntegration} */
const adminIntegration = {
	name: 'admin',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			// 登录。未登录时这三个也只是普通接口，真正的守卫在 middleware.ts。
			injectRoute({ pattern: '/api/auth/login', entrypoint: './src/server/auth-login.ts' });
			injectRoute({ pattern: '/api/auth/logout', entrypoint: './src/server/auth-logout.ts' });
			injectRoute({ pattern: '/api/auth/me', entrypoint: './src/server/auth-me.ts' });

			// 正文写接口。三个都在 middleware.ts 的守卫名单里，且各自内部还有一道 requireAdmin。
			injectRoute({ pattern: '/api/content/save', entrypoint: './src/server/content-save.ts' });
			injectRoute({
				pattern: '/api/content/create',
				entrypoint: './src/server/content-create.ts',
			});
			injectRoute({ pattern: '/api/content/meta', entrypoint: './src/server/content-meta.ts' });

			// 题库**写**接口（导入题目 / 填答案 / 删题）。放在这个 integration 而不是
			// quizApiIntegration 里，因为它们**要登录**——和上面三个正文写接口同一套三层守卫
			// （middleware.ts 的 GUARDED_QUIZ + 各自内部的 requireAdmin）。
			// 公开的那几条 /api/quiz/*（next / answer / list / item）留在 quizApiIntegration，别混。
			// ⚠️ 它们是**写**接口这件事本身就是分界：读的那两条已经搬到公开那边去了。
			injectRoute({
				pattern: '/api/quiz/admin/edit',
				entrypoint: './src/server/quiz-admin-edit.ts',
			});
			injectRoute({
				pattern: '/api/quiz/admin/import',
				entrypoint: './src/server/quiz-admin-import.ts',
			});
		},
		// 以下页面**永远**按请求渲染，这样改完/新建完刷新就能看到新内容。
		//
		// 只能在这里改：页面文件里的 `export const prerender` 是被静态正则解析的，
		// 没法条件化，也读不到环境变量。
		//
		// 为什么不是「构建期预渲染、改完再构建」：那正是被合掉的那套做法。
		// 本站的核心诉求（见 src/content/blog/online-note-editing.md）是
		// 「改完保存，刷新就能看到新渲染结果，不要『保存 → 重新构建全站』」。
		'astro:route:setup': ({ route }) => {
			const component = route.component?.replace(/\\/g, '/') ?? '';

			// 详情页：保存正文后刷新即见
			const detail = component.match(/\/pages\/([^/]+)\/\[\.\.\.slug\]\.astro$/);
			if (detail && EDITABLE_SECTIONS.includes(detail[1])) {
				route.prerender = false;
				return;
			}

			// 列表页：新建出来的内容要立刻出现在列表里。
			// 内容层是构建期固化的快照，靠它永远看不到新文件，所以这些页面按请求渲染并直接扫盘。
			const list = component.match(/\/pages\/([^/]+)\/index\.astro$/);
			if (list && CREATABLE_SECTIONS.includes(list[1])) {
				route.prerender = false;
				return;
			}

			// 首页：精选卡片、侧栏统计、以及用 define:vars 序列化进 HTML 的全局搜索索引
			// 同样吃这三个集合。不一起改的话，「新建了一篇文章，首页搜不到」。
			if (/\/pages\/home\.astro$/.test(component)) {
				route.prerender = false;
				return;
			}

			// /admin/ 是自己声明 export const prerender = false 的，不用在这里管。
			//
			// 其余页面（/about/、/quiz/、/chat/ 等）保持预渲染：它们不显示内容列表，
			// 也就没有「新建了看不见」的问题。代价是那些页面上拿不到登录态
			// （预渲染产物在运行时是静态文件，中间件不参与），所以右下角的「+」
			// 只在首页/列表页/详情页上出现。
			//
			// RSS 也刻意留着预渲染（/rss.xml）。它没有「谁登录了」这个概念，
			// 而订阅者读到的本来就是构建那一刻的快照——那是 RSS 该有的语义，
			// 不是 bug。新发的文章要等下一次 `npm run build` 才进 feed。
		},
	},
};

// https://astro.build/config
export default defineConfig({
	// 部署时必须显式传 SITE_URL（例如 SITE_URL=https://你的域名），它决定 canonical、
	// RSS 和 sitemap 里的绝对地址。
	//
	// 兜底值是 localhost 而不是线上域名：万一忘了传，产物里写的是一眼就能看出不对的
	// http://localhost:3000，而不是一个**看起来很正常**的旧站地址——后者会被搜索引擎
	// 静默收录，等发现时已经错了很久。
	site: process.env.SITE_URL || 'http://localhost:3000',
	adapter: node({ mode: 'standalone' }),
	// @huggingface/transformers 会加载 onnxruntime-node 的原生 .node 绑定，
	// 交给 Vite 打包会处理不了这些原生二进制；让 SSR 直接运行时从 node_modules 解析。
	// （node_modules 在线上 `npm ci` 后一直存在，deploy 配方本就依赖它。）
	vite: {
		ssr: {
			external: ['@huggingface/transformers', 'onnxruntime-node', '@huggingface/tokenizers', 'sharp'],
		},
	},
	// 这里以前有一个 `vite.define.__CONTENT_EDIT__`，把「这是不是编辑构建」做成构建期字面量
	// 替换进所有产物。合并之后这个问题不存在了：没有第二种构建，也就没有「构建时是 A、
	// 运行时是 B」的可能。编辑器按钮现在的判据是 **Astro.locals.admin**（每个请求解析一次），
	// 那本来就是个运行时值，不需要任何构建期常量。
	integrations: [
		mdx(),
		// 全站唯一的 Vue 岛：/home/ 终端窗格右侧的站长形象（src/components/TerminalBot.vue）。
		// 只为它一个组件引入整个 Vue——意味着 /home/ 会多出一份 Vue runtime。
		// 值得的边界很窄：**只有这个岛**。聊天页是刻意保持原生 JS 的，
		// 那页有 163 项 jsdom 回归盯着，重写的收益抵不过风险。
		// 岛用 client:visible 挂载，SSR 出一个能点、能读的真链接，没有 JS 也照样跳 /chat/。
		vue(),
		// /chat/ 现在是真功能页，照常收录（以前静态构建的那版说明页要排除在外，现在没这回事了）
		sitemap(),
		chatApiIntegration,
		viewsApiIntegration,
		quizApiIntegration,
		adminIntegration,
	],
	fonts: [
		{
			provider: fontProviders.local(),
			name: 'Atkinson',
			cssVariable: '--font-atkinson',
			fallbacks: ['sans-serif'],
			options: {
				variants: [
					{
						src: ['./src/assets/fonts/atkinson-regular.woff'],
						weight: 400,
						style: 'normal',
						display: 'swap',
					},
					{
						src: ['./src/assets/fonts/atkinson-bold.woff'],
						weight: 700,
						style: 'normal',
						display: 'swap',
					},
				],
			},
		},
	],
});
