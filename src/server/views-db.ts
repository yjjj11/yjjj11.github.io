import { openDataDb } from './sqlite';

// 浏览量是**自建**的，不蒜子已经摘掉。摘掉的理由是两条独立的故障叠在一起，
// 两头都不通，所以线上浏览量恒为 0（不是「本地才这样」）：
//
//   1. 页面上的元素 id 少了 `value_` 中缀。不蒜子的脚本是按
//      `"busuanzi_value_" + key` 去 getElementById 的（key 只有 site_pv / site_uv /
//      page_pv），而页面写的是 `busuanzi_site_pv` / `busuanzi_page_pv`——
//      一次都匹配不上，写死在 HTML 里的那个 0 就永远不变。
//   2. 它依赖的 cdn.busuanzi.cc 后端已经死了。实测 POST 它的 /api.php 连续四次
//      全是 524（网关超时），脚本能下载下来（那只是 CDN 上的静态缓存），但计数
//      要回调的源站不响应。
//
// 自建的三个好处，正好对着这个站的三条现实：
//   · 不依赖第三方——那家的源站已经不响应了；
//   · 本地就能看到数字涨——本地是唯一能当场验证「它到底通没通」的地方；
//   · 不靠域名计数——生产机没有域名、端口还是非标准的，而按 host 计数的服务
//     在那种环境下身份会散架（换个端口就是另一个「站点」）。
//
// 库文件是 data/views.db，和 quiz.db / site.db 并列，三个库各管一摊
// （题库 / 认证 / 浏览）。它们之间没有一次 JOIN，分开放比塞一个库好找。

const DB_NAME = 'views.db';

// 只有一张表，而且**不存第二个计数器**：全站总浏览是 SUM(pv) 现算的。
// 另存一个「总量」列就得管两边同步，而「总量」和「各页之和」对不上是这类
// 统计最经典的烂账——干脆让它没有对不上的可能。
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pageviews (
	path       TEXT PRIMARY KEY,
	pv         INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL
);
`;

const handle = () => openDataDb(DB_NAME, SCHEMA);

/** 只读，不计数。 */
export async function readViews(path: string): Promise<{ page: number; site: number }> {
	const db = await handle();
	const row = db.prepare('SELECT pv FROM pageviews WHERE path = ?').get(path) as
		| { pv: number }
		| undefined;
	const total = db.prepare('SELECT COALESCE(SUM(pv), 0) AS n FROM pageviews').get() as {
		n: number;
	};
	return { page: row?.pv ?? 0, site: total.n };
}

/**
 * 记一次浏览，并把最新的两个数字一起返回。
 *
 * 两个数字一起返回是有意的：Sidebar（全站）和文章页（本篇）经常**同页共存**，
 * 让它们各自发一次请求会把同一次浏览记两遍。所以一次页面加载只发一次 POST，
 * 谁在页面上就填谁（见 BaseHead.astro 里那段内联脚本）。
 */
export async function recordView(path: string): Promise<{ page: number; site: number }> {
	const db = await handle();
	db.prepare(
		`INSERT INTO pageviews (path, pv, updated_at) VALUES (?, 1, ?)
		 ON CONFLICT(path) DO UPDATE SET pv = pv + 1, updated_at = excluded.updated_at`,
	).run(path, new Date().toISOString());
	return readViews(path);
}
