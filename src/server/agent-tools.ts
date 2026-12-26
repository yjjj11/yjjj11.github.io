import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { defaultTopK, listArticles, readArticle, searchChunks } from './rag-store';

// LangChain 工具定义。三个工具都只读磁盘内容，不写任何东西。
// 结果以纯文本返回（带文章链接），模型可以据此引用来源。

const MAX_SNIPPET = 1500;
const MAX_ARTICLE = 12000;

export const searchKnowledgeTool = tool(
	async ({ query, topK }) => {
		const k = Math.min(Math.max(topK ?? defaultTopK(), 1), 10);
		const rows = await searchChunks(query, k);
		if (!rows.length) {
			return '没有检索到与问题相关的站点内容。可以换个关键词，或者调用 list_articles 看看站里有哪些文章。';
		}
		return rows
			.map((r, i) => {
				const section = r.section ? ` · ${r.section}` : '';
				const body = r.content.length > MAX_SNIPPET ? r.content.slice(0, MAX_SNIPPET) + '…' : r.content;
				return `[${i + 1}] 《${r.title}》${section}\n链接：${r.url}\n相关度：${r.score.toFixed(3)}\n${body}`;
			})
			.join('\n\n---\n\n');
	},
	{
		name: 'search_knowledge',
		description:
			'在站长的博客知识库（博客文章、学习笔记、项目介绍、解决方案）中做语义检索。' +
			'凡是问题涉及站长的文章、笔记、项目、解决方案、技术经历或站点本身，都应先调用本工具检索，' +
			'再根据返回片段回答，不要凭记忆编造。返回相关片段、标题、章节和链接。',
		schema: z.object({
			query: z.string().describe('检索的问题或关键词，尽量具体'),
			topK: z.number().int().min(1).max(10).optional().describe('返回片段数量，默认 5'),
		}),
	},
);

export const readArticleTool = tool(
	async ({ path }) => {
		const article = await readArticle(path);
		if (!article) {
			return `没有找到文章：${path}。可以先用 search_knowledge 或 list_articles 确认准确的链接/路径。`;
		}
		const meta = [
			`标题：${article.title}`,
			`链接：${article.url}`,
			article.category ? `分类：${article.category}` : '',
			article.tags.length ? `标签：${article.tags.join('、')}` : '',
		]
			.filter(Boolean)
			.join('\n');
		const body =
			article.body.length > MAX_ARTICLE
				? article.body.slice(0, MAX_ARTICLE) + '\n\n…（全文过长，已截断）'
				: article.body;
		return `${meta}\n\n${body}`;
	},
	{
		name: 'read_article',
		description:
			'按链接或路径读取站点上一篇内容的完整正文。当 search_knowledge 返回的片段不足以回答问题、' +
			'或需要文章的详细内容时使用。path 可以是 /blog/xxx/、/notes/xxx/、/projects/xxx/、/solutions/xxx/。',
		schema: z.object({
			path: z.string().describe('文章链接或路径，例如 /blog/spsc-lockfree-ring-buffer/'),
		}),
	},
);

export const listArticlesTool = tool(
	async ({ section }) => {
		const items = await listArticles(section);
		if (!items.length) return '这个分区目前没有文章。';
		return items
			.map((a, i) => {
				const tags = a.tags.length ? ` [${a.tags.join(', ')}]` : '';
				const desc = a.description ? `：${a.description}` : '';
				const date = a.pubDate ? ` (${a.pubDate})` : '';
				return `${i + 1}. 《${a.title}》 ${a.url}${date}${tags}${desc}`;
			})
			.join('\n');
	},
	{
		name: 'list_articles',
		description:
			'列出站点上的内容（标题、链接、简介、日期、标签）。用于不知道具体写什么关键词、' +
			'或想了解站里有哪些文章/项目/笔记/解决方案时。可按分区过滤。',
		schema: z.object({
			section: z
				.enum(['blog', 'notes', 'solutions', 'projects'])
				.optional()
				.describe('分区：blog（博客）、notes（笔记）、solutions（解决方案）、projects（项目）。不填则列全部'),
		}),
	},
);

export const agentTools = [searchKnowledgeTool, readArticleTool, listArticlesTool];
