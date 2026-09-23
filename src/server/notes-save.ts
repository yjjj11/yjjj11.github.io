import type { APIRoute } from 'astro';
import { getCollection } from 'astro:content';
import { root } from 'astro:config/server';
import { open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { renderNoteMarkdown } from './markdown';

// 这个路由只在 NOTES_EDIT=1 的构建里被注入（见 astro.config.mjs）。
// 公网部署绝不会带上它——否则任何人都能改写笔记。
export const prerender = false;

const MAX_BODY = 512 * 1024;
const NOTES_DIR = path.join(fileURLToPath(root), 'src', 'content', 'notes');

const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8' },
	});

export const POST: APIRoute = async ({ request }) => {
	let payload: { id?: unknown; body?: unknown };
	try {
		payload = (await request.json()) as typeof payload;
	} catch {
		return json({ error: '请求格式错误' }, 400);
	}

	const id = typeof payload?.id === 'string' ? payload.id.trim() : '';
	if (!id) return json({ error: '缺少笔记 id' }, 400);

	if (typeof payload?.body !== 'string') return json({ error: '正文格式错误' }, 400);
	const body = payload.body.trim();
	if (!body) return json({ error: '正文不能为空' }, 400);
	if (body.length > MAX_BODY) return json({ error: '正文过长（上限 512 KB）' }, 413);

	// 路径不拿 id 拼：id 是 glob loader 归一化过的 slug（`TCP 三次握手.md` → `tcp-三次握手`），
	// 不是文件名。从内容层反查真实路径，恶意 id 只会查不到，不会变成越界路径。
	const entry = (await getCollection('notes')).find((e) => e.id === id);
	if (!entry?.filePath) return json({ error: '找不到这篇笔记' }, 404);

	const abs = path.resolve(fileURLToPath(root), entry.filePath);
	const rel = path.relative(NOTES_DIR, abs);
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		return json({ error: '路径越界' }, 400);
	}

	let raw: string;
	try {
		raw = await readFile(abs, 'utf8');
	} catch {
		return json({ error: '读取原文件失败' }, 500);
	}

	// 原文结构实测为：'---' + rawFrontmatter + '---' + content（content 带前导空行）。
	// 所以正文起点是 raw.length - content.length，用尾部长度反推比数破折号稳。
	const before = parseFrontmatter(raw);
	const bodyStart = raw.length - before.content.length;
	if (bodyStart <= 0 || !before.content.trim()) {
		return json({ error: '原文件没有可定位的正文' }, 409);
	}
	const lead = before.content.slice(0, before.content.length - before.content.trimStart().length);
	const next = raw.slice(0, bodyStart) + lead + body + '\n';

	// 渲染兜底：确认这份正文能被渲染管线吃下去，抛错就拒绝保存、原文件一个字节不动。
	//
	// 它拦不住什么，别误解：代码块里写 Shiki 不认识的语言**不会**报错。
	// 实测给一篇笔记塞 ```notalang 后 `astro build` 退出码 0、页面照常生成，
	// 产物是 data-language="plaintext" 的纯文本块——降级而非抛错。
	// 所以这里不是「语言名检查」；它防的是渲染管线本身抛异常，
	// 例如将来往 astro.config.mjs 加了 remark/rehype 插件、插件对某段正文报错。
	try {
		await renderNoteMarkdown(body, pathToFileURL(abs));
	} catch (err) {
		return json({ error: `渲染失败，已取消保存：${(err as Error).message}` }, 422);
	}

	// 防炸构建的兜底断言：frontmatter 必须逐字节不变。
	// 它被改写就意味着 Zod schema 可能失配，那会炸掉整站构建，比丢一次编辑严重得多。
	const after = parseFrontmatter(next);
	if (after.rawFrontmatter !== before.rawFrontmatter) {
		return json({ error: 'frontmatter 被改动，已中止' }, 500);
	}
	if (after.content.trim() !== body) {
		return json({ error: '正文写入校验失败' }, 500);
	}

	// 原子写入：临时文件必须同目录（跨目录 rename 不保证原子），
	// 且 `.tmp-` 后缀不会被 `**/*.{md,mdx}` 匹配到，不会被 loader 当内容读走。
	const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
	try {
		const handle = await open(tmp, 'w');
		try {
			await handle.writeFile(next, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, abs);
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => {});
		return json({ error: `写入失败：${(err as Error).message}` }, 500);
	}

	return json({ ok: true, id, bytes: Buffer.byteLength(next, 'utf8') });
};
