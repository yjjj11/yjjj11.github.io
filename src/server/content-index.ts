import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { root } from 'astro:config/server';
import { parseFrontmatter } from '@astrojs/markdown-remark';

// 运行时的「磁盘索引」：直接扫 src/content/<集合>/ 目录，绕开内容层。
//
// 为什么需要它：内容层是**构建期固化**的快照，服务端跑起来之后 getCollection()
// 读的还是构建那一刻的数据。于是「刚新建的文件」在快照里不存在——列表页不会多一行、
// 详情页按 slug 查不到会 404、连正文写接口都反查不到 filePath。
//
// 它现在是**所有**列表页 / 首页 / 详情页的数据来源，不再是编辑构建的特例：
// 两套构建合并之后，那些页面全部改成按请求渲染，而磁盘索引才是和
// 「改完刷新即见」一致的来源（详见 load-items.ts 顶上的注释）。

// 集合白名单。目录路径**只从这个白名单推导**，绝不拿请求里的字符串去拼路径。
// 下面两处（本文件与 content-create.ts）共用同一份，避免两处漂移。
export const COLLECTIONS = ['blog', 'projects', 'solutions', 'notes'] as const;
export type Collection = (typeof COLLECTIONS)[number];

// 允许在网页端新建的集合。项目页必填 github 链接和难度星级，手机上填很别扭，所以不给建。
export const CREATABLE = ['blog', 'notes', 'solutions'] as const;
export type CreatableCollection = (typeof CREATABLE)[number];

export const CONTENT_DIR = path.join(fileURLToPath(root), 'src', 'content');

// 和内容层的 CollectionEntry 保持结构兼容：调用方（Sidebar / PostCard / DocNav）
// 只用到 id、filePath、data 这三样，所以运行时可以直接传进去。
export interface IndexItem {
	id: string;
	/** 相对项目根，如 `src/content/notes/foo.md`——和内容层的 filePath 同一个含义 */
	filePath: string;
	data: Record<string, any>;
}

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);

const num = (v: unknown, fallback: number): number =>
	typeof v === 'number' && Number.isFinite(v) ? v : fallback;

const toStringArray = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

// 归一成 Date。**这一步不能省**：pubDate 的类型取决于源文件有没有加引号——
// 不加引号时 YAML 会把 `2026-09-23` 当时间戳解析成 Date 对象，加了引号则是字符串。
// 而列表页排序写的是 `b.data.pubDate.valueOf() - a.data.pubDate.valueOf()`，
// 两个字符串相减是 NaN，排序会**静默**失效；FormattedDate 收到字符串则会在
// date.toISOString() 上直接抛错。两种都得挡住。
function toDate(v: unknown): Date | null {
	if (v instanceof Date) return Number.isNaN(v.valueOf()) ? null : v;
	if (typeof v === 'string' || typeof v === 'number') {
		const d = new Date(v);
		return Number.isNaN(d.valueOf()) ? null : d;
	}
	return null;
}

// 对齐 Zod schema 的默认值。这里**不是校验**，只是让组件拿到的形状和内容层一致：
// tags 会被 `.join(' ')` 和 `.map()` 用，tech 同理，order/difficulty 会参与排序和运算，
// 缺一个就是 undefined 上做运算——NaN 或者抛错。
function normalize(raw: Record<string, unknown>, mtime: Date): Record<string, any> {
	return {
		...raw,
		title: str(raw.title, '(无标题)'),
		description: str(raw.description),
		category: str(raw.category),
		tags: toStringArray(raw.tags),
		// 解析不出来时退回文件修改时间，至少排序还是确定的
		pubDate: toDate(raw.pubDate) ?? mtime,
		order: num(raw.order, 0),
		difficulty: num(raw.difficulty, 3),
		tech: toStringArray(raw.tech),
	};
}

/**
 * 扫一个集合的目录，返回磁盘上此刻真实存在的内容。
 *
 * **刻意不做缓存**，每次调用都重新读盘。加缓存会让「刚新建的文件刷新一下看不见」，
 * 正好把这个功能本身毁掉。本机几十个文件，开销可以忽略。
 *
 * 只处理平铺的文件（与现状一致）：`**\/*.{md,mdx}` 理论上含子目录，
 * 但嵌套文件的 id 规则（`dir/name`）和这里不一样，等真有子目录了再说。
 */
export async function loadContentIndex(collection: Collection): Promise<IndexItem[]> {
	const dir = path.join(CONTENT_DIR, collection);

	let names: string[];
	try {
		names = (await readdir(dir, { withFileTypes: true }))
			.filter((e) => e.isFile() && /\.(md|mdx)$/i.test(e.name))
			.map((e) => e.name);
	} catch {
		// 目录不存在就当空集合，不抛——一个空目录不该让整页 500
		return [];
	}

	// 原子写入留下的临时文件叫 `xxx.md.tmp-<pid>-<ts>`，后缀不是 .md，上面已经滤掉了。
	// 再排一次序是为了让 pubDate 相同的条目顺序稳定：不同构建之间 readdir 的顺序不保证一致。
	names.sort((a, b) => a.localeCompare(b));

	const items = await Promise.all(
		names.map(async (name): Promise<IndexItem | null> => {
			const abs = path.join(dir, name);
			try {
				const [raw, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)]);
				const parsed = parseFrontmatter(raw);
				return {
					// 文件名主干就是 id。前提是文件名是 slug-clean 的
					// （glob loader 用 github-slugger 归一化主干，纯净名字是不动点；
					// 中文也会原样保留）。新建接口用严格正则保证了这一点。
					id: name.replace(/\.(md|mdx)$/i, ''),
					filePath: path.join('src', 'content', collection, name),
					data: normalize(parsed.frontmatter as Record<string, unknown>, info.mtime),
				};
			} catch {
				// 单个文件读不动或 frontmatter 坏掉，就跳过它，不让一个坏文件拖垮整页
				return null;
			}
		}),
	);

	return items.filter((i): i is IndexItem => i !== null);
}

/**
 * 按 id 在集合里找一个文件，找不到返回 null。
 *
 * 故意复用 loadContentIndex 而不是直接拼路径：路径只在白名单目录 + readdir 出来的
 * 真实文件名之间产生，请求里的字符串永远不参与拼路径。几十个文件的代价在本机可以忽略。
 */
export async function findInIndex(
	collection: Collection,
	id: string,
): Promise<IndexItem | null> {
	if (!id) return null;
	const items = await loadContentIndex(collection);
	return items.find((i) => i.id === id) ?? null;
}
