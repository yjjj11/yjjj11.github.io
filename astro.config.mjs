// @ts-check

import mdx from '@astrojs/mdx';
import node from '@astrojs/node';
import sitemap from '@astrojs/sitemap';
import { defineConfig, fontProviders } from 'astro/config';

// 两种构建目标，共用同一份代码：
//   默认         → 纯静态构建（GitHub Pages），不含任何服务端代码
//   BUILD_TARGET=server → 启用 Node adapter 并注入 /api/chat 路由（部署到自己的服务器）
const isServer = process.env.BUILD_TARGET === 'server';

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

// https://astro.build/config
export default defineConfig({
	// 服务器部署时用 SITE_URL 覆盖，例如 SITE_URL=http://1.2.3.4:4321
	site: process.env.SITE_URL || 'https://yjjj11.github.io',
	...(isServer && { adapter: node({ mode: 'standalone' }) }),
	integrations: [mdx(), sitemap(), ...(isServer ? [chatApiIntegration] : [])],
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
