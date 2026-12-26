import { root } from 'astro:config/server';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFrontmatter } from '@astrojs/markdown-remark';
import { renderMarkdownBody } from './markdown';

/**
 * 从磁盘现读一篇内容的正文，并渲染成 HTML。
 *
 * 四个详情页（blog / notes / solutions / projects）**每个请求**都会调它。
 * 这正是「改完刷新即见」的实现方式：页面不再来自构建期快照，而是当场读盘。
 *
 * 关于调用方用 `await import('../../server/live-body')` 而不是顶层 import：
 * 那是「两套构建」时代留下的痕迹——当时要靠动态 import 把 Shiki 和这条代码路径
 * 挡在静态产物之外。现在没有静态产物了，两种写法都对，动态 import 只是**多余的**，
 * 不是必需的。想简化可以改成静态 import，但没必要专门为它跑一趟改动。
 */
export async function loadLiveBody(filePath: string): Promise<{ body: string; html: string }> {
	const abs = path.resolve(fileURLToPath(root), filePath);
	const raw = await readFile(abs, 'utf8');
	const body = parseFrontmatter(raw).content.trim();
	const html = await renderMarkdownBody(body, pathToFileURL(abs));
	return { body, html };
}
