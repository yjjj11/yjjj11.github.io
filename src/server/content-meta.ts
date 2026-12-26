import type { APIRoute } from 'astro';
import { CREATABLE, loadContentIndex, type CreatableCollection } from './content-index';
import { requireAdmin } from './auth';

// 常驻路由（见 astro.config.mjs）。它只读、不改任何东西，但**一样要鉴权**：
// 它返回的是「我站上有哪些分类、哪些标签」，那是给新建表单做建议用的内部数据，
// 对访客没用处。中间件拦了一道，这里再拦一道。
export const prerender = false;

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

/**
 * 给新建表单的 <datalist> 提供「已有分类 / 已有标签」建议。
 *
 * 存在的理由很具体：笔记页和问题解决页是**按分类字符串精确分组**的，
 * 手机上把它们打成错字（「计算机组成原理」打成「计算机组成」），
 * 列表页上就会凭空多出一组，而且要手动回终端改文件才能收拾。
 *
 * 数据从磁盘索引来而不是内容层快照，所以刚新建的分类刷新一下就能出现在建议里。
 */
export const GET: APIRoute = async ({ url, locals }) => {
	const denied = requireAdmin(locals);
	if (denied) return denied;

	const collection = (url.searchParams.get('collection') || '').trim();
	if (!CREATABLE.includes(collection as CreatableCollection)) {
		return json({ error: '未知的集合' }, 400);
	}

	const items = await loadContentIndex(collection as CreatableCollection);

	const categoryCount = new Map<string, number>();
	const tagCount = new Map<string, number>();

	for (const item of items) {
		const category = item.data.category;
		if (typeof category === 'string' && category) {
			categoryCount.set(category, (categoryCount.get(category) ?? 0) + 1);
		}
		const tags = item.data.tags;
		if (Array.isArray(tags)) {
			for (const tag of tags) {
				if (typeof tag === 'string' && tag) {
					tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1);
				}
			}
		}
	}

	// 用得多的排前面——新建时最可能想选的通常就是最常用的那个
	const byUsageThenName = (m: Map<string, number>) =>
		[...m.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
			.map(([name]) => name);

	return json({
		collection,
		categories: byUsageThenName(categoryCount),
		tags: byUsageThenName(tagCount),
	});
};
