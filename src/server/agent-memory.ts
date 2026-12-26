import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { openAgentDb, type Db } from './agent-db';

// 对话记忆：按 conversationId 存在 data/agent.db 里。
//
// 表结构（2026-12 加侧边栏时扩了「对话表」）：
//   conversations   —— 对话表：id / visitor_id / title / title_auto / created_at / updated_at
//   chat_messages   —— 历史记录表：conversation_id / role / content / created_at
//
// 老库里的 chat_messages 叫 thread_id：init() 里会先做一次列重命名 + 回填 conversations，
// 所以升级不需要删库。conversation_id 就是原来的 threadId（前端 localStorage 里的那个）。
//
// 只存「用户提问 + 最终回答」两列，不存思维链和工具中间结果——
// 那些是本次运行的草稿，回灌进下一轮只会白烧 token。

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
	id TEXT PRIMARY KEY,
	visitor_id TEXT NOT NULL DEFAULT '',
	title TEXT NOT NULL DEFAULT '新对话',
	title_auto INTEGER NOT NULL DEFAULT 1,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_visitor ON conversations(visitor_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS chat_messages (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	conversation_id TEXT NOT NULL,
	role TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
`;

const MAX_MESSAGES = () => Math.max(2, Number(process.env.AGENT_MEMORY_MESSAGES || 20));
const DEFAULT_TITLE = '新对话';
const MAX_TITLE = 60;

let readyPromise: Promise<Db> | null = null;

async function init(): Promise<Db> {
	const handle = await openAgentDb('agent.db', SCHEMA);
	const cols = (handle.prepare('PRAGMA table_info(chat_messages)').all() as { name: string }[]).map(
		(c) => c.name,
	);
	if (cols.includes('thread_id') && !cols.includes('conversation_id')) {
		// 老库：把历史记录表的 thread_id 改名成 conversation_id
		handle.exec('ALTER TABLE chat_messages RENAME COLUMN thread_id TO conversation_id');
	}
	handle.exec(
		'CREATE INDEX IF NOT EXISTS idx_chat_messages_conv ON chat_messages(conversation_id, id)',
	);

	// 回填：老库里已有消息、但对话表里没有的 conversation，补一行。
	const orphans = handle
		.prepare(
			`SELECT m.conversation_id AS id, MIN(m.created_at) AS created_at, MAX(m.created_at) AS updated_at
			 FROM chat_messages m LEFT JOIN conversations c ON c.id = m.conversation_id
			 WHERE c.id IS NULL GROUP BY m.conversation_id`,
		)
		.all() as { id: string; created_at: number; updated_at: number }[];
	if (orphans.length) {
		const firstUser = handle.prepare(
			"SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user' ORDER BY id LIMIT 1",
		);
		const ins = handle.prepare(
			`INSERT OR IGNORE INTO conversations (id, visitor_id, title, title_auto, created_at, updated_at)
			 VALUES (?, '', ?, 1, ?, ?)`,
		);
		for (const o of orphans) {
			const row = firstUser.get(o.id) as { content: string } | undefined;
			ins.run(
				o.id,
				row ? deriveTitle(row.content) : DEFAULT_TITLE,
				Number(o.created_at) || Date.now(),
				Number(o.updated_at) || Date.now(),
			);
		}
	}
	return handle;
}

async function db(): Promise<Db> {
	if (!readyPromise) {
		readyPromise = init().catch((err) => {
			readyPromise = null;
			throw err;
		});
	}
	return readyPromise;
}

export function isValidThreadId(id: string): boolean {
	return /^[A-Za-z0-9_-]{8,100}$/.test(id);
}

export function isValidVisitorId(id: string): boolean {
	return /^[A-Za-z0-9_-]{8,100}$/.test(id);
}

export function deriveTitle(text: string): string {
	const clean = String(text || '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!clean) return DEFAULT_TITLE;
	return clean.length > 24 ? clean.slice(0, 24) + '…' : clean;
}

/** 读最近 N 条消息，按时间正序返回 LangChain 的 HumanMessage / AIMessage。 */
export async function loadHistory(
	conversationId: string,
	maxMessages = MAX_MESSAGES(),
): Promise<BaseMessage[]> {
	const handle = await db();
	const rows = handle
		.prepare(
			'SELECT role, content FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?',
		)
		.all(conversationId, maxMessages) as { role: string; content: string }[];
	rows.reverse();
	const out: BaseMessage[] = [];
	for (const row of rows) {
		if (!row.content) continue;
		out.push(row.role === 'assistant' ? new AIMessage(row.content) : new HumanMessage(row.content));
	}
	// 截断点可能落在一对问答中间：开头是 assistant 的话模型会顺着一段没头没尾的回答说下去
	while (out.length && out[0]._getType() !== 'human') out.shift();
	return out;
}

export interface StoredTurn {
	role: 'user' | 'assistant';
	content: string;
}

export async function appendMessages(
	conversationId: string,
	turns: StoredTurn[],
	visitorId = '',
): Promise<void> {
	if (!turns.length) return;
	const handle = await db();
	const now = Date.now();
	// 对话行不存在就补建（兼容旧版客户端只发 threadId 不带 visitorId 的情况）
	if (isValidThreadId(conversationId)) {
		handle
			.prepare(
				`INSERT OR IGNORE INTO conversations (id, visitor_id, title, title_auto, created_at, updated_at)
				 VALUES (?, ?, ?, 1, ?, ?)`,
			)
			.run(conversationId, visitorId || '', DEFAULT_TITLE, now, now);
		if (visitorId) {
			handle
				.prepare(
					"UPDATE conversations SET visitor_id = ? WHERE id = ? AND visitor_id = ''",
				)
				.run(visitorId, conversationId);
		}
	}

	const ins = handle.prepare(
		'INSERT INTO chat_messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)',
	);
	handle.exec('BEGIN');
	try {
		turns.forEach((t, i) => {
			if (t.content) ins.run(conversationId, t.role, t.content, now + i);
		});
		// 单对话最多留 200 条，防止无限增长
		handle
			.prepare(
				`DELETE FROM chat_messages WHERE conversation_id = ? AND id NOT IN (
					SELECT id FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 200
				)`,
			)
			.run(conversationId, conversationId);

		// 对话表：更新时间；自动标题只在用户还没手动命名过、且还是默认标题时，用第一条用户消息生成
		const firstUser = turns.find((t) => t.role === 'user' && t.content);
		if (firstUser) {
			handle
				.prepare(
					`UPDATE conversations SET updated_at = ?,
						title = CASE WHEN title_auto = 1 AND (title = '' OR title = ?) THEN ? ELSE title END
					 WHERE id = ?`,
				)
				.run(now, DEFAULT_TITLE, deriveTitle(firstUser.content), conversationId);
		} else {
			handle.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
		}
		handle.exec('COMMIT');
	} catch (err) {
		handle.exec('ROLLBACK');
		throw err;
	}
}

/** 重新生成：把该对话最后一条 assistant 消息删掉（前端也已经把气泡撤了）。 */
export async function deleteLastAssistant(conversationId: string): Promise<boolean> {
	const handle = await db();
	const row = handle
		.prepare(
			"SELECT id FROM chat_messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1",
		)
		.get(conversationId) as { id: number } | undefined;
	if (!row) return false;
	handle.prepare('DELETE FROM chat_messages WHERE id = ?').run(row.id);
	return true;
}

export async function clearThread(conversationId: string): Promise<void> {
	const handle = await db();
	handle.prepare('DELETE FROM chat_messages WHERE conversation_id = ?').run(conversationId);
}

/* ---------- 对话表（侧边栏） ---------- */

export interface ConversationRow {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
}

function toConversation(row: {
	id: string;
	title: string;
	created_at: number;
	updated_at: number;
}): ConversationRow {
	return {
		id: row.id,
		title: row.title || DEFAULT_TITLE,
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
	};
}

export async function listConversations(visitorId: string): Promise<ConversationRow[]> {
	if (!isValidVisitorId(visitorId)) return [];
	const handle = await db();
	const rows = handle
		.prepare(
			`SELECT id, title, created_at, updated_at FROM conversations
			 WHERE visitor_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 100`,
		)
		.all(visitorId) as {
		id: string;
		title: string;
		created_at: number;
		updated_at: number;
	}[];
	return rows.map(toConversation);
}

export async function getConversation(
	conversationId: string,
): Promise<{
	id: string;
	visitorId: string;
	title: string;
	createdAt: number;
	updatedAt: number;
} | null> {
	const handle = await db();
	const row = handle
		.prepare(
			'SELECT id, visitor_id, title, created_at, updated_at FROM conversations WHERE id = ?',
		)
		.get(conversationId) as
		| { id: string; visitor_id: string; title: string; created_at: number; updated_at: number }
		| undefined;
	if (!row) return null;
	return {
		id: row.id,
		visitorId: row.visitor_id || '',
		title: row.title || DEFAULT_TITLE,
		createdAt: Number(row.created_at) || 0,
		updatedAt: Number(row.updated_at) || 0,
	};
}

/**
 * 新建对话（幂等）：id 已存在时直接返回。
 * 如果该 id 是迁移过来的老对话（visitor_id 为空），允许首个访问者认领。
 */
export async function createConversation(
	conversationId: string,
	visitorId: string,
	title?: string,
): Promise<{ conversation: ConversationRow; created: boolean }> {
	const handle = await db();
	const existing = await getConversation(conversationId);
	if (existing) {
		if (existing.visitorId && existing.visitorId !== visitorId) {
			throw Object.assign(new Error('对话不属于当前访客'), { code: 'FORBIDDEN' });
		}
		if (!existing.visitorId && isValidVisitorId(visitorId)) {
			handle
				.prepare('UPDATE conversations SET visitor_id = ? WHERE id = ?')
				.run(visitorId, conversationId);
		}
		return {
			conversation: {
				id: existing.id,
				title: existing.title,
				createdAt: existing.createdAt,
				updatedAt: existing.updatedAt,
			},
			created: false,
		};
	}
	const now = Date.now();
	const cleanTitle = cleanUserTitle(title) || DEFAULT_TITLE;
	const titleAuto = cleanTitle === DEFAULT_TITLE ? 1 : 0;
	handle
		.prepare(
			`INSERT INTO conversations (id, visitor_id, title, title_auto, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(conversationId, visitorId || '', cleanTitle, titleAuto, now, now);
	return {
		conversation: { id: conversationId, title: cleanTitle, createdAt: now, updatedAt: now },
		created: true,
	};
}

/** 确保对话行存在；不改变已有标题/时间。 */
export async function ensureConversation(
	conversationId: string,
	visitorId: string,
): Promise<void> {
	const handle = await db();
	const existing = await getConversation(conversationId);
	if (existing) {
		if (visitorId && !existing.visitorId) {
			handle
				.prepare("UPDATE conversations SET visitor_id = ? WHERE id = ? AND visitor_id = ''")
				.run(visitorId, conversationId);
		}
		return;
	}
	const now = Date.now();
	handle
		.prepare(
			`INSERT OR IGNORE INTO conversations (id, visitor_id, title, title_auto, created_at, updated_at)
			 VALUES (?, ?, ?, 1, ?, ?)`,
		)
		.run(conversationId, visitorId || '', DEFAULT_TITLE, now, now);
}

function cleanUserTitle(title?: string): string {
	if (typeof title !== 'string') return '';
	return title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
}

/** 重命名对话。title_auto 置 0，之后发消息不会再自动改标题。 */
export async function renameConversation(
	conversationId: string,
	visitorId: string,
	title: string,
): Promise<ConversationRow | null> {
	const clean = cleanUserTitle(title);
	if (!clean) throw new Error('标题不能为空');
	const handle = await db();
	const existing = await getConversation(conversationId);
	if (!existing) return null;
	if (existing.visitorId && existing.visitorId !== visitorId) {
		throw Object.assign(new Error('对话不属于当前访客'), { code: 'FORBIDDEN' });
	}
	const now = Date.now();
	handle
		.prepare('UPDATE conversations SET title = ?, title_auto = 0, updated_at = ?, visitor_id = ? WHERE id = ?')
		.run(clean, now, existing.visitorId || visitorId, conversationId);
	return {
		id: conversationId,
		title: clean,
		createdAt: existing.createdAt,
		updatedAt: now,
	};
}

export interface HistoryMessage {
	role: 'user' | 'assistant';
	content: string;
	createdAt: number;
}

export async function loadMessagesForView(
	conversationId: string,
): Promise<HistoryMessage[]> {
	const handle = await db();
	const rows = handle
		.prepare(
			'SELECT role, content, created_at FROM chat_messages WHERE conversation_id = ? ORDER BY id ASC',
		)
		.all(conversationId) as { role: string; content: string; created_at: number }[];
	return rows.map((r) => ({
		role: r.role === 'assistant' ? 'assistant' : 'user',
		content: r.content,
		createdAt: Number(r.created_at) || 0,
	}));
}
