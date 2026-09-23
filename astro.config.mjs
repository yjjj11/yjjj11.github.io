// @ts-check

import mdx from '@astrojs/mdx';
import node from '@astrojs/node';
import sitemap from '@astrojs/sitemap';
import { defineConfig, fontProviders } from 'astro/config';

// 三种构建目标，共用同一份代码：
//   默认                  → 纯静态构建（GitHub Pages），不含任何服务端代码
//   BUILD_TARGET=server   → 启用 Node adapter 并注入 /api/chat 路由（部署到自己的服务器）
//   BUILD_TARGET=server
//   CONTENT_EDIT=1        → 再额外注入正文写接口、四个分区的详情页改按请求渲染（只在本机编辑时用）
const isServer = process.env.BUILD_TARGET === 'server';

// 正文编辑开关刻意与 BUILD_TARGET 分开。
// 如果复用 BUILD_TARGET，那么把服务器部署到公网时会连带暴露写接口，
// 任何人都能改写你的文章——这是这个功能里唯一真正危险的失误。
const contentEdit = process.env.CONTENT_EDIT === '1';

// 编辑构建里改成按请求渲染的分区（详情页）。四个分区都能改正文。
const EDITABLE_SECTIONS = ['blog', 'projects', 'solutions', 'notes'];

// 可以在网页端**新建**内容的分区。项目页必填 github 链接和难度星级，手机上填很别扭，所以不给建。
// 这是 src/server/content-index.ts 里 CREATABLE 的副本：那边是整个白名单的单一来源，
// 但配置文件不能 import 它（那个模块要用 astro:config/server，在配置阶段还不存在）。改一处记得改两处。
const CREATABLE_SECTIONS = ['blog', 'notes', 'solutions'];

// 聊天 API 只在服务器构建时注入。静态构建里这个路由根本不存在，
// 所以 /chat/ 用构建期常量 __SERVER_BUILD__ 决定渲染聊天界面还是「需要服务端部署」的说明页——
// 那是编译期消解，不是运行时探测：前端从来没有「探测不到就隐藏」这回事。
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
// 写接口同理只在编辑构建里存在，公网服务器上这个路由根本不会被创建。
/** @type {import('astro').AstroIntegration} */
const contentEditIntegration = {
	name: 'content-edit',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			if (isServer && contentEdit) {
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
			// isServer 也要判：光敲 `CONTENT_EDIT=1 astro build` 时没有 adapter，
			// 把页面改成按请求渲染会以 NoAdapterInstalled 让整次构建失败。
			// npm run build:edit 两个变量都带，收紧这条不影响它。
			if (!isServer || !contentEdit) return;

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
	// 服务器部署时用 SITE_URL 覆盖，例如 SITE_URL=http://1.2.3.4:4321
	site: process.env.SITE_URL || 'https://yjjj11.github.io',
	...(isServer && { adapter: node({ mode: 'standalone' }) }),
	// 把「这是不是编辑构建」做成一个**构建期字面量**，替换进所有产物。
	//
	// 为什么不能直接读 process.env（页面里 `process.env.CONTENT_EDIT === '1'`）：SSR 页面
	// 的 frontmatter 是**每个请求**跑一遍的，而跑服务的命令（`node ./dist/server/entry.mjs`）
	// 并不带 BUILD_TARGET / CONTENT_EDIT。实测 dist/server 的 BaseLayout chunk 里
	// 保留着 process.env.BUILD_TARGET 的运行时读取——也就是说按 env 判断的话，
	// 编辑构建里那几个 SSR 详情页上的悬浮按钮和聊天窗**都会凭空消失**。
	//
	// define 成字面量还带来第二个好处：静态构建里它是 false，
	// `if (__CONTENT_EDIT__) { … await import('…/content-index') }` 会被静态消除，
	// node:fs 那套磁盘扫描代码根本不会进静态产物。
	vite: {
		define: {
			__CONTENT_EDIT__: JSON.stringify(contentEdit),
			__SERVER_BUILD__: JSON.stringify(isServer),
		},
	},
	integrations: [
		mdx(),
		// 静态版（GitHub Pages）的 /chat/ 只是一张「需要服务端部署」的说明页，别让搜索引擎收录，
		// 也别被 scripts/baidu-push.sh 推上去；服务器版它是真功能页，照常收录。
		// filter 收到的是完整绝对 URL，尾斜杠有没有取决于插件配置，所以正则里写成可选的。
		sitemap({ filter: (page) => isServer || !/\/chat\/?$/.test(page) }),
		...(isServer ? [chatApiIntegration] : []),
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
