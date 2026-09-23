// @ts-check

import mdx from '@astrojs/mdx';
import node from '@astrojs/node';
import sitemap from '@astrojs/sitemap';
import { defineConfig, fontProviders } from 'astro/config';

// 三种构建目标，共用同一份代码：
//   默认                  → 纯静态构建（GitHub Pages），不含任何服务端代码
//   BUILD_TARGET=server   → 启用 Node adapter 并注入 /api/chat 路由（部署到自己的服务器）
//   BUILD_TARGET=server
//   NOTES_EDIT=1          → 再额外注入笔记写接口、笔记页改按请求渲染（只在本机编辑时用）
const isServer = process.env.BUILD_TARGET === 'server';

// 笔记编辑开关刻意与 BUILD_TARGET 分开。
// 如果复用 BUILD_TARGET，那么把服务器部署到公网时会连带暴露写接口，
// 任何人都能改写笔记——这是这个功能里唯一真正危险的失误。
const notesEdit = process.env.NOTES_EDIT === '1';

// 聊天 API 只在服务器构建时注入，静态构建时该路由根本不存在，
// 前端探测不到就会自动隐藏聊天入口。
/** @type {import('astro').AstroIntegration} */
const chatApiIntegration = {
	name: 'chat-api',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			injectRoute({ pattern: '/api/chat', entrypoint: './src/server/chat.ts' });
		},
	},
};

// 笔记在线编辑：只在 NOTES_EDIT=1 时生效。
// 写接口同理只在编辑构建里存在，公网服务器上这个路由根本不会被创建。
/** @type {import('astro').AstroIntegration} */
const notesEditIntegration = {
	name: 'notes-edit',
	hooks: {
		'astro:config:setup': ({ injectRoute }) => {
			if (isServer && notesEdit) {
				injectRoute({ pattern: '/api/notes/save', entrypoint: './src/server/notes-save.ts' });
			}
		},
		// 笔记详情页在编辑构建里改成按请求渲染，这样保存后刷新就能看到新内容。
		// 只能在这里改：页面文件里的 `export const prerender` 是被静态正则解析的，
		// 没法用环境变量条件化——写死在文件里会让静态构建也变 SSR，
		// 而静态构建没有 adapter，会以 NoAdapterInstalled 直接失败。
		'astro:route:setup': ({ route }) => {
			const component = route.component?.replace(/\\/g, '/') ?? '';
			if (notesEdit && /\/pages\/notes\/\[\.\.\.slug\]\.astro$/.test(component)) {
				route.prerender = false;
			}
		},
	},
};

// https://astro.build/config
export default defineConfig({
	// 服务器部署时用 SITE_URL 覆盖，例如 SITE_URL=http://1.2.3.4:4321
	site: process.env.SITE_URL || 'https://yjjj11.github.io',
	...(isServer && { adapter: node({ mode: 'standalone' }) }),
	integrations: [
		mdx(),
		sitemap(),
		...(isServer ? [chatApiIntegration] : []),
		notesEditIntegration,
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
