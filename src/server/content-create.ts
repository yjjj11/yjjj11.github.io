import type { APIRoute } from 'astro';
import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { renderMarkdownBody } from './markdown';
import { CONTENT_DIR, CREATABLE, type CreatableCollection } from './content-index';
import { requireAdmin } from './auth';

// 这个路由**常驻**（见 astro.config.mjs），所以鉴权是它的一部分，不是可选项。
// 中间件已经拦了一道，下面再拦一道——理由写在 auth.ts 的 requireAdmin 上。
export const prerender = false;

const MAX_BODY = 512 * 1024;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 500;
const MAX_CATEGORY = 50;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 30;
const MAX_SLUG = 80;

// CJK 统一表意文字的码点范围
const CJK_START = 0x4e00;
const CJK_END = 0x9fff;

/**
 * 文件名是否 slug-clean（只允许小写字母、数字、连字符和中文）。
 *
 * 为什么卡这么死：文件名主干就是内容的 id。glob loader 用 github-slugger 归一化主干，
 * 而这里放行的字符正好都是 slug 的不动点（中文也原样保留），所以 id 恒等于文件名主干。
 * 一旦放进来大写、空格、点、下划线，slug 就会被改写，id 不再等于文件名——
 * 结果是「文件确实写进去了，但访问不到、也编辑不了」，而且全程不会有任何报错。
 *
 * 这里按码点逐个判断而不是写正则：范围条件更直白，也免得在源码里塞 unicode 转义。
 */
function isValidSlug(s: string): boolean {
	if (!s || s.length > MAX_SLUG) return false;
	if (s.startsWith('-') || s.endsWith('-') || s.includes('--')) return false;
	for (const ch of s) {
		const c = ch.codePointAt(0)!;
		const isLower = c >= 0x61 && c <= 0x7a; // a-z
		const isDigit = c >= 0x30 && c <= 0x39; // 0-9
		const isHyphen = c === 0x2d; // -
		const isCjk = c >= CJK_START && c <= CJK_END;
		if (!isLower && !isDigit && !isHyphen && !isCjk) return false;
	}
	return true;
}

// 单行字段里出现控制字符（换行、制表符等）就直接拒。
// 下面拼 frontmatter 时不为换行做转义，放进来就能把 YAML 结构撑破。
function hasControlChar(s: string): boolean {
	for (const ch of s) {
		const c = ch.codePointAt(0)!;
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
}

/**
 * 标题 → 文件名。请求里 slug 留空时用这个兜底。
 *
 * 和前端 NewContent.astro 内联脚本里那份 slugify 是同一套规则，但**没法共用**：
 * 内联脚本不经打包器，import 不了。改一处记得改另一处。
 * （两边对 BMP 之外的字——例如 𠮷——都会丢掉，行为一致。）
 */
function slugifyTitle(title: string): string {
	let out = '';
	let prevHyphen = false;
	for (const ch of title.trim().toLowerCase()) {
		const c = ch.codePointAt(0)!;
		// 空白（含全角空格）和下划线都折成连字符
		const m = c === 0x20 || c === 0x3000 || c === 0x09 || c === 0x5f ? 0x2d : c;
		const isLower = m >= 0x61 && m <= 0x7a;
		const isDigit = m >= 0x30 && m <= 0x39;
		const isHyphen = m === 0x2d;
		const isCjk = m >= CJK_START && m <= CJK_END;
		if (!isLower && !isDigit && !isHyphen && !isCjk) continue;
		// 连字符不能打头、不能连续
		if (isHyphen && (prevHyphen || out === '')) continue;
		out += String.fromCodePoint(m);
		prevHyphen = isHyphen;
	}
	if (out.length > MAX_SLUG) out = out.slice(0, MAX_SLUG);
	while (out.endsWith('-')) out = out.slice(0, -1);
	return out;
}

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

// JSON 字符串字面量就是合法的 YAML 双引号标量，转义规则也一样（\ 和 "）。
// 所以这里不需要引 YAML 库——仓库靠 npm ci 部署，少一个传递依赖少一份风险。
const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// 去掉首尾空白；空串或含控制字符（含换行）视为无效
function clean(v: unknown): string | null {
	if (typeof v !== 'string') return null;
	const s = v.trim();
	if (!s || hasControlChar(s)) return null;
	return s;
}

export const POST: APIRoute = async ({ request, locals }) => {
	const denied = requireAdmin(locals);
	if (denied) return denied;

	let payload: Record<string, unknown>;
	try {
		payload = (await request.json()) as Record<string, unknown>;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	// —— 1. 集合白名单 ——
	// 只允许白名单里的集合，且目录路径**只从白名单推导**，绝不拿请求里的字符串拼路径。
	const collection = typeof payload.collection === 'string' ? payload.collection.trim() : '';
	if (!CREATABLE.includes(collection as CreatableCollection)) {
		return json({ error: '未知的集合（只能新建文章、笔记、问题解决）' }, 400);
	}

	// —— 2. 标题（要先有它，文件名才可能按它生成）——
	const title = clean(payload.title);
	if (!title) return json({ error: '标题不能为空，也不能含换行' }, 400);
	if (title.length > MAX_TITLE) return json({ error: `标题过长（上限 ${MAX_TITLE} 字）` }, 400);

	// —— 3. 文件名 ——
	// 留空就按标题生成：手机上打一个英文文件名很烦，中文标题直接当文件名也照样能访问
	// （URL 会变成百分号编码，长了点，但确定通）。前端也会随标题预填，这里是后端的兜底。
	const asked = typeof payload.slug === 'string' ? payload.slug.trim() : '';
	const slug = asked || slugifyTitle(title);
	if (!isValidSlug(slug)) {
		return json(
			{
				error: asked
					? '文件名只能用小写字母、数字、连字符和中文（不能有空格、点、斜杠或大写）'
					: '没能从标题里取出可用的文件名，请手动填一个（只能用中文、小写字母、数字和连字符）',
			},
			400,
		);
	}

	// —— 4. 其余单行字段 ——
	const description = clean(payload.description);
	if (!description) return json({ error: '描述不能为空，也不能含换行' }, 400);
	if (description.length > MAX_DESCRIPTION) {
		return json({ error: `描述过长（上限 ${MAX_DESCRIPTION} 字）` }, 400);
	}

	// 三个集合的 schema 都要 category：笔记和问题解决页按它分组，缺了就归到「其他」。
	// 所以统一要求填。
	const category = clean(payload.category);
	if (!category) return json({ error: '分类不能为空，也不能含换行' }, 400);
	if (category.length > MAX_CATEGORY) {
		return json({ error: `分类过长（上限 ${MAX_CATEGORY} 字）` }, 400);
	}

	// —— 5. 标签 ——
	const tags: string[] = [];
	if (payload.tags !== undefined && payload.tags !== null) {
		if (!Array.isArray(payload.tags)) return json({ error: '标签格式不对' }, 400);
		if (payload.tags.length > MAX_TAGS) {
			return json({ error: `标签过多（上限 ${MAX_TAGS} 个）` }, 400);
		}
		for (const raw of payload.tags) {
			const tag = clean(raw);
			// 非字符串（比如 ["a", ["b"]] 这种）和空串都落到这里
			if (!tag) return json({ error: '标签必须是非空的单行字符串' }, 400);
			if (tag.length > MAX_TAG_LENGTH) {
				return json({ error: `标签过长（单个上限 ${MAX_TAG_LENGTH} 字）` }, 400);
			}
			if (!tags.includes(tag)) tags.push(tag);
		}
	}

	// —— 6. 正文 ——
	if (typeof payload.body !== 'string') return json({ error: '正文格式错误' }, 400);
	const body = payload.body.trim();
	if (!body) return json({ error: '正文不能为空' }, 400);
	if (body.length > MAX_BODY) return json({ error: '正文过长（上限 512 KB）' }, 413);

	// —— 7. 目标路径 ——
	// isValidSlug 已经禁掉了所有路径分隔符，这里的越界检查是纵深防御（和 content-save.ts 同款）。
	const baseDir = path.join(CONTENT_DIR, collection);
	const abs = path.join(baseDir, `${slug}.md`);
	const rel = path.relative(baseDir, abs);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		return json({ error: '路径越界' }, 400);
	}

	// —— 8. 先把完整文件拼出来，校验全过了才碰磁盘 ——
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	// 和现有内容文件一致：不加引号的 YYYY-MM-DD。
	// （YAML 会把它当时间戳解析成 Date，z.coerce.date() 对 Date 和字符串都吃。）
	const pubDate = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

	const lines = [
		'---',
		`title: ${q(title)}`,
		`description: ${q(description)}`,
		`category: ${q(category)}`,
	];
	if (tags.length) lines.push(`tags: [${tags.map(q).join(', ')}]`);
	lines.push(`pubDate: ${pubDate}`, '---', '', body, '');
	const next = lines.join('\n');

	// 渲染兜底：确认这份正文能被渲染管线吃下去。放在建文件之前，失败就什么都不留下。
	try {
		await renderMarkdownBody(body, pathToFileURL(abs));
	} catch (err) {
		return json({ error: `渲染失败，已取消新建：${(err as Error).message}` }, 422);
	}

	// 自己生成的东西必须能被解析器原样读回来。读不回来就是转义写错了，
	// 那会写出一个 Zod 解析不了的文件、炸掉整站构建——宁可什么都不建。
	const roundTrip = parseFrontmatter(next);
	const fm = roundTrip.frontmatter as Record<string, unknown>;
	const readBack = Array.isArray(fm.tags) ? (fm.tags as unknown[]) : [];
	const tagsOk = tags.length === readBack.length && tags.every((t, i) => readBack[i] === t);
	const readPubDate =
		fm.pubDate instanceof Date ? fm.pubDate.toISOString().slice(0, 10) : String(fm.pubDate);
	if (
		fm.title !== title ||
		fm.description !== description ||
		fm.category !== category ||
		!tagsOk ||
		readPubDate !== pubDate ||
		roundTrip.content.trim() !== body
	) {
		return json({ error: '生成的 frontmatter 自检失败，已中止' }, 500);
	}

	// —— 9. 独占创建 ——
	// `wx` = 只新建、不覆盖，目标存在时必然抛 EEXIST。
	// 这是「绝不覆盖已有内容」的硬保证：不靠先查后写（那中间有竞态），靠文件系统本身。
	let handle;
	try {
		handle = await open(abs, 'wx');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
			return json({ error: `已存在同名文件：${slug}.md`, exists: true }, 409);
		}
		return json({ error: `创建失败：${(err as Error).message}` }, 500);
	}

	try {
		await handle.writeFile(next, 'utf8');
		await handle.sync();
		await handle.close();
	} catch (err) {
		await handle.close().catch(() => {});
		// 这个文件是上面 'wx' 刚建出来的，一定是自己的，可以安全删掉
		await rm(abs, { force: true }).catch(() => {});
		return json({ error: `写入失败：${(err as Error).message}` }, 500);
	}

	return json({
		ok: true,
		collection,
		id: slug,
		title,
		bytes: Buffer.byteLength(next, 'utf8'),
		// 前端拿到就跳过去。此时详情页已经改成按请求渲染 + 读磁盘索引，不用重新构建就能看。
		url: `/${collection}/${slug}/`,
	});
};
