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
// 剩下一个开关，它只关乎**安全**，跟部署形态无关：
//   CONTENT_EDIT=1 → 额外注入正文写接口、四个分区的详情页和列表页改按请求渲染（只在本机编辑时用）
// 写接口没有任何鉴权，靠「只监听 127.0.0.1」这一条约束兜底。
// 所以它必须是一个得显式敲上去的开关，绝不能跟着部署形态一起默认打开——
// 那是这个功能里唯一真正危险的失误。
const contentEdit = process.env.CONTENT_EDIT === '1';

// 编辑构建里改成按请求渲染的分区（详情页）。四个分区都能改正文。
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
		},
	},
};

// 正文在线编辑：只在 CONTENT_EDIT=1 时生效。
// 不带这个开关构建时，下面三个写接口的路由根本不会被创建。
/** @type {import('astro').AstroIntegration} */
const contentEditIntegration = {
	name: 'content-edit',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			if (contentEdit) {
				injectRoute({ pattern: '/api/content/save', entrypoint: './src/server/content-save.ts' });
				injectRoute({
					pattern: '/api/content/create',
					entrypoint: './src/server/content-create.ts',
				});
				injectRoute({ pattern: '/api/content/meta', entrypoint: './src/server/content-meta.ts' });
			}
		},
		// 以下页面在编辑构建里改成按请求渲染，这样改完/新建完刷新就能看到新内容。
		// 只能在这里改：页面文件里的 `export const prerender` 是被静态正则解析的，
		// 没法用环境变量条件化——写死在文件里会让静态构建也变 SSR，
		// 而静态构建没有 adapter，会以 NoAdapterInstalled 直接失败。
		'astro:route:setup': ({ route }) => {
			const component = route.component?.replace(/\\/g, '/') ?? '';
			if (!contentEdit) return;

			// 详情页：保存正文后刷新即见
			const detail = component.match(/\/pages\/([^/]+)\/\[\.\.\.slug\]\.astro$/);
			if (detail && EDITABLE_SECTIONS.includes(detail[1])) {
				route.prerender = false;
				return;
			}

			// 列表页：新建出来的内容要立刻出现在列表里。
			// 内容层是构建期固化的快照，靠它永远看不到新文件，所以这些页面改按请求渲染并直接扫盘。
			const list = component.match(/\/pages\/([^/]+)\/index\.astro$/);
			if (list && CREATABLE_SECTIONS.includes(list[1])) {
				route.prerender = false;
				return;
			}

			// 首页：精选卡片、侧栏统计、以及用 define:vars 序列化进 HTML 的全局搜索索引
			// 同样吃这三个集合。不一起改的话，「新建了一篇文章，首页搜不到」。
			if (/\/pages\/home\.astro$/.test(component)) {
				route.prerender = false;
			}

			// RSS 刻意不动：本地编辑构建没有订阅者，不值得再为它加一条 SSR 规则。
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
	// 把「这是不是编辑构建」做成一个**构建期字面量**，替换进所有产物。
	//
	// 为什么不能直接读 process.env（页面里 `process.env.CONTENT_EDIT === '1'`）：SSR 页面
	// 的 frontmatter 是**每个请求**跑一遍的，而跑服务的命令（`node ./dist/server/entry.mjs`）
	// 并不带 CONTENT_EDIT。实测 dist/server 的 BaseLayout chunk 里保留着 process.env 的
	// 运行时读取——也就是说按 env 判断的话，编辑构建里那几个 SSR 详情页上的悬浮按钮
	// **会凭空消失**。
	//
	// define 成字面量还带来第二个好处：非编辑构建里它是 false，
	// `if (__CONTENT_EDIT__) { … await import('…/content-index') }` 会被静态消除，
	// node:fs 那套磁盘扫描代码根本不会进产物。
	vite: {
		define: {
			__CONTENT_EDIT__: JSON.stringify(contentEdit),
		},
	},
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
		contentEditIntegration,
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
