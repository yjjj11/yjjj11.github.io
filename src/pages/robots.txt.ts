import type { APIRoute } from 'astro';

// robots.txt 以前是 public/ 里的静态文件，sitemap 地址硬编码成 https://yjjj11.github.io/…
// 站点搬到自己服务器之后那个地址会指向一个已经冻结的旧站，搜索引擎照着爬就是白爬。
//
// 改成端点，从 context.site 拼——它跟着 SITE_URL 走，换域名不用回来改这个文件。
// 这里没有 export const prerender = false，所以它照常预渲染成 dist/client/robots.txt。
export const GET: APIRoute = ({ site }) => {
	const sitemap = new URL('sitemap-index.xml', site ?? 'http://localhost:3000');

	return new Response(
		`# ZYJs Blog — 允许所有搜索引擎蜘蛛抓取
User-agent: *
Allow: /

Sitemap: ${sitemap.href}
`,
		{ headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
	);
};
