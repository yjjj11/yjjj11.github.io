import { createMarkdownProcessor, markdownConfigDefaults } from '@astrojs/markdown-remark';

type Processor = Awaited<ReturnType<typeof createMarkdownProcessor>>;

// Shiki 是按需加载语言的：第一次渲染约 650ms，之后每次约 50ms。
// standalone 服务器是长驻进程，所以渲染器只建一次、之后一直复用。
let processor: Promise<Processor> | null = null;

function getProcessor(): Promise<Processor> {
	processor ??= createMarkdownProcessor({ ...markdownConfigDefaults });
	return processor;
}

/**
 * 把 markdown 正文渲染成 HTML。
 *
 * 用的是 Astro 自己的渲染管线，产物与静态构建一致（实测：归零标签间空白后逐字符相同），
 * 所以 global.css 里 `.post-body .astro-code` 那套代码块样式照常生效。
 *
 * 注意：astro.config.mjs 目前没有 markdown 配置块，这里就照搬 Astro 的默认值。
 * 若将来给 Astro 加了 markdown 配置，必须同步改这里，否则两边渲染会分叉。
 */
export async function renderNoteMarkdown(body: string, fileURL: URL): Promise<string> {
	const { code } = await (await getProcessor()).render(body, { fileURL });
	return code;
}

// 预热，免得第一个请求替所有人等 Shiki
void getProcessor();
