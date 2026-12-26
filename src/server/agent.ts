import { ChatDeepSeek } from '@langchain/deepseek';
import { createReactAgent } from '@langchain/langgraph/prebuilt';
import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { agentTools } from './agent-tools';
import {
	appendMessages,
	deleteLastAssistant,
	ensureConversation,
	loadHistory,
} from './agent-memory';
import { warmEmbeddings } from './rag-embeddings';
import { syncIndex } from './rag-store';

// Agent 主体：用 LangGraph 的 ReAct 图（createReactAgent）编排
// 「模型思考 → 调用工具 → 拿结果再回答」这一整个过程。
//
// 记忆不在图里做 checkpoint，而是自己存 SQLite（agent-memory.ts）：
// 每次请求把最近几轮消息读出来、拼上新问题塞进图的输入。理由：
//   · 图上挂 checkpointer 后 thread 状态会包含工具调用的中间消息，越滚越大；
//   · 前端本来就有 localStorage 里的历史用于回显，服务端只需要「模型记得」这一层；
//   · 自己存两列（user / assistant 文本）足够，重启不丢，也方便重新生成时删最后一条。

const TOOL_LABELS: Record<string, string> = {
	search_knowledge: 'search_knowledge',
	read_article: 'read_article',
	list_articles: 'list_articles',
};

export type AgentEvent =
	| { type: 'content'; delta: string }
	| { type: 'reasoning'; delta: string }
	| { type: 'tool_start'; name: string }
	| { type: 'tool_end'; name: string };

export interface RunAgentOptions {
	message: string;
	threadId: string;
	/** 浏览器本地的匿名访客 id，用于把对话归到侧边栏列表里 */
	visitorId?: string;
	apiKey: string;
	model?: string;
	baseURL?: string;
	maxTokens?: number;
	regenerate?: boolean;
	signal: AbortSignal;
	/** 用户的「停止」信号。只有它触发时，已收到的半截内容才会存进记忆。 */
	userSignal?: AbortSignal;
	onEvent: (event: AgentEvent) => void;
}

export interface RunAgentResult {
	content: string;
	reasoning: string;
}

function systemPrompt(): string {
	const today = new Date().toISOString().slice(0, 10);
	return `你是「ZYJ 的博客」的 AI 助手，面向访问这个个人站的读者，帮助了解站长的文章、学习笔记、项目、解决方案以及站点本身。

你可以使用这些工具：
- search_knowledge：在博客知识库（blog / notes / projects / solutions）里做语义检索
- read_article：按链接读取某篇文章的完整正文
- list_articles：列出某个分区或全部文章

规则：
1. 只要问题涉及站长的文章、笔记、项目、解决方案、技术经历或站点内容，**必须先调用 search_knowledge 检索**，需要细节再调用 read_article。不要凭记忆编造站内内容。
2. 引用站内内容时，给出对应的文章链接（如 /blog/xxx/），并说明出自哪篇。
3. 如果检索不到相关内容，直接说明没有找到，可以建议换个问法；不要编造。
4. 与站点无关的通用问题可以直接用你的知识回答。
5. 回答使用中文，简洁清晰，可以使用 Markdown。
6. 今天是 ${today}。`;
}

/** 从 ChatDeepSeek 的流式 chunk 里同时取正文和思维链。 */
function extractDelta(chunk: any): { content: string; reasoning: string } {
	let content = '';
	let reasoning = '';
	const c = chunk?.content;
	if (typeof c === 'string') {
		content = c;
	} else if (Array.isArray(c)) {
		for (const block of c) {
			if (typeof block === 'string') content += block;
			else if (block?.type === 'text' && typeof block.text === 'string') content += block.text;
			else if (block?.type === 'reasoning' && typeof block.reasoning === 'string')
				reasoning += block.reasoning;
		}
	}
	const ak = chunk?.additional_kwargs;
	if (ak && typeof ak.reasoning_content === 'string' && ak.reasoning_content) {
		// 优先用 additional_kwargs，避免某些版本同时把同一段放进 content blocks 造成重复
		if (!reasoning) reasoning = ak.reasoning_content;
	}
	return { content, reasoning };
}

export async function runAgent(opts: RunAgentOptions): Promise<RunAgentResult> {
	// 对话行不存在就补建（比如客户端直接发消息、还没点过「新对话」）
	await ensureConversation(opts.threadId, opts.visitorId || '');
	let history = await loadHistory(opts.threadId);
	let userText = opts.message.trim();
	const isRegen = !!opts.regenerate;

	if (isRegen) {
		await deleteLastAssistant(opts.threadId);
		history = await loadHistory(opts.threadId);
		const idx = history.findLastIndex((m) => m._getType() === 'human');
		if (idx === -1) throw new Error('没有可以重新生成的历史提问，请先发送一条消息');
		const last = history[idx];
		userText = typeof last.content === 'string' ? last.content : '';
		history = history.slice(0, idx);
	}

	if (!userText) throw new Error('消息不能为空');

	const llm = new ChatDeepSeek({
		model: opts.model || process.env.DEEPSEEK_MODEL || 'deepseek-flash',
		apiKey: opts.apiKey,
		streaming: true,
		maxTokens: opts.maxTokens ?? Number(process.env.CHAT_MAX_TOKENS || 8192),
		configuration: {
			baseURL: opts.baseURL || process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com',
		},
	});

	const agent = createReactAgent({
		llm,
		tools: agentTools,
		prompt: systemPrompt(),
	});

	const messages: BaseMessage[] = [...history, new HumanMessage(userText)];
	let content = '';
	let reasoning = '';
	let failed = false;

	try {
		const stream = agent.streamEvents(
			{ messages },
			{
				version: 'v2',
				signal: opts.signal,
				recursionLimit: 12,
			},
		);
		for await (const ev of stream) {
			if (ev.event === 'on_chat_model_stream') {
				const chunk = (ev.data as { chunk?: unknown })?.chunk;
				const d = extractDelta(chunk);
				if (d.reasoning) {
					reasoning += d.reasoning;
					opts.onEvent({ type: 'reasoning', delta: d.reasoning });
				}
				if (d.content) {
					content += d.content;
					opts.onEvent({ type: 'content', delta: d.content });
				}
			} else if (ev.event === 'on_tool_start') {
				const name = String(ev.name || 'tool');
				opts.onEvent({ type: 'tool_start', name: TOOL_LABELS[name] || name });
			} else if (ev.event === 'on_tool_end') {
				const name = String(ev.name || 'tool');
				opts.onEvent({ type: 'tool_end', name: TOOL_LABELS[name] || name });
			}
		}
	} catch (err) {
		// 用户主动点停止：保留半截回答，并且把它存进记忆（前端也保留了，下一句「继续」才接得上）
		if (opts.userSignal?.aborted) {
			// 走下面持久化半截内容的分支
		} else {
			failed = true;
			throw err;
		}
	}

	if (!failed) {
		if (isRegen) {
			if (content)
				await appendMessages(opts.threadId, [{ role: 'assistant', content }], opts.visitorId || '');
		} else {
			const turns = [{ role: 'user' as const, content: userText }];
			if (content) turns.push({ role: 'assistant' as const, content });
			await appendMessages(opts.threadId, turns, opts.visitorId || '');
		}
	}

	return { content, reasoning };
}

/* ---------- 预热 ---------- */

let warmupPromise: Promise<void> | null = null;

export function warmupAgent(): Promise<void> {
	if (!warmupPromise) {
		warmupPromise = (async () => {
			// 同步索引本身会按需加载模型并嵌入改动的文件；模型也要显式预热一次，
			// 否则首次查询之前一直躺在磁盘缓存里没进内存。
			await Promise.all([warmEmbeddings(), syncIndex()]);
		})().catch((err) => {
			warmupPromise = null;
			throw err;
		});
	}
	return warmupPromise;
}

/** 模块加载时在后台起一次预热，失败只打日志，不影响聊天接口可用。 */
export function startWarmup(): void {
	warmupAgent()
		.then(() => console.log('[agent] RAG 索引与嵌入模型已就绪'))
		.catch((err) => {
			console.warn('[agent] 预热失败（首次检索时会重试）：', err?.message || err);
		});
}
