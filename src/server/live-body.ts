import { root } from 'astro:config/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { renderMarkdownBody } from './markdown';

/**
 * 从磁盘现读一篇内容的正文，并渲染成 HTML。
 *
 * 只在编辑构建（CONTENT_EDIT=1）里被各详情页**动态 import**——
 * 动态 import 是刻意的：静态构建的产物里不会出现 Shiki 和这条代码路径。
 * 所以调用方必须写成 `await import('../../server/live-body')`，别改成顶层 import。
 */
export async function loadLiveBody(filePath: string): Promise<{ body: string; html: string }> {
	const abs = path.resolve(fileURLToPath(root), filePath);
	const raw = await readFile(abs, 'utf8');
	const body = parseFrontmatter(raw).content.trim();
	const html = await renderMarkdownBody(body, pathToFileURL(abs));
	return { body, html };
}
