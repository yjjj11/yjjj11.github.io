import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Document } from '@langchain/core/documents';
import { Embeddings } from '@langchain/core/embeddings';
import { VectorStore } from '@langchain/core/vectorstores';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { openAgentDb, type Db } from './agent-db';
import { contentDir } from './agent-paths';
import { LocalBgeEmbeddings } from './rag-embeddings';

// RAG 的向量库：**SQLite 文件**（`data/rag.db`），按项目现有习惯用 Node 内置 node:sqlite，
// 不引任何原生依赖（faiss / hnswlib 那类要编译的东西在 WSL 和线上都是负担）。
// 语料只有 35 篇、两百来 KB，分块后几百条向量，暴力算余弦相似度是毫秒级的事。
//
// 套了 LangChain 的 VectorStore 接口（similaritySearchVectorWithScore 等），
// 上层可以当普通向量库用。

const COLLECTIONS = ['blog', 'projects', 'solutions', 'notes'] as const;
type Collection = (typeof COLLECTIONS)[number];

const CHUNK_SIZE = 900;
const CHUNK_OVERLAP = 120;
const DEFAULT_TOP_K = 5;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rag_files (
	source TEXT PRIMARY KEY,
	size INTEGER NOT NULL,
	mtime_ms REAL NOT NULL,
	hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rag_chunks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	source TEXT NOT NULL,
	chunk_index INTEGER NOT NULL,
	url TEXT NOT NULL,
	title TEXT NOT NULL,
	section TEXT NOT NULL,
	collection TEXT NOT NULL,
	slug TEXT NOT NULL,
	content TEXT NOT NULL,
	embedding TEXT NOT NULL,
	UNIQUE(source, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_source ON rag_chunks(source);
`;

let dbPromise: Promise<Db> | null = null;
function db(): Promise<Db> {
	if (!dbPromise) {
		dbPromise = openAgentDb('rag.db', SCHEMA).catch((err) => {
			dbPromise = null;
			throw err;
		});
	}
	return dbPromise;
}

let embeddings: LocalBgeEmbeddings | null = null;
function getEmbeddings(): LocalBgeEmbeddings {
	if (!embeddings) embeddings = new LocalBgeEmbeddings();
	return embeddings;
}

/* ---------- frontmatter / 分块 ---------- */

interface ArticleMeta {
	title: string;
	description: string;
	category: string;
	tags: string[];
	pubDate: string;
	github: string;
	tech: string[];
}

function unquote(s: string): string {
	const t = s.trim();
	if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
		return t.slice(1, -1);
	}
	return t;
}

function parseList(s: string): string[] {
	const t = s.trim();
	if (t.startsWith('[')) {
		try {
			const j = JSON.parse(t);
			if (Array.isArray(j)) return j.map(String);
		} catch {
			/* 不是严格 JSON（比如没加引号的中文 tags），退回按逗号切 */
		}
		return t
			.slice(1, t.endsWith(']') ? -1 : undefined)
			.split(',')
			.map((x) => unquote(x))
			.filter(Boolean);
	}
	return t ? [unquote(t)] : [];
}

function parseFrontmatter(raw: string): { meta: ArticleMeta; body: string } {
	const meta: ArticleMeta = {
		title: '',
		description: '',
		category: '',
		tags: [],
		pubDate: '',
		github: '',
		tech: [],
	};
	if (!raw.startsWith('---')) return { meta, body: raw };
	const end = raw.indexOf('\n---', 3);
	if (end === -1) return { meta, body: raw };
	const fm = raw.slice(3, end);
	const body = raw.slice(end + 4).replace(/^\r?\n/, '');
	for (const line of fm.split(/\r?\n/)) {
		const i = line.indexOf(':');
		if (i < 1) continue;
		const key = line.slice(0, i).trim();
		const val = line.slice(i + 1).trim();
		switch (key) {
			case 'title':
				meta.title = unquote(val);
				break;
			case 'description':
				meta.description = unquote(val);
				break;
			case 'category':
				meta.category = unquote(val);
				break;
			case 'tags':
				meta.tags = parseList(val);
				break;
			case 'pubDate':
				meta.pubDate = unquote(val);
				break;
			case 'github':
				meta.github = unquote(val);
				break;
			case 'tech':
				meta.tech = parseList(val);
				break;
		}
	}
	return { meta, body };
}

interface Article {
	source: string; // 相对项目根：src/content/blog/xxx.md
	collection: Collection;
	slug: string;
	url: string;
	meta: ArticleMeta;
	body: string;
	hash: string;
}

function collectionUrl(collection: Collection, slug: string): string {
	return `/${collection}/${slug}/`;
}

/** 按 `##` / `###` 标题切成小节，再用 LangChain 的分割器把过长的小节切块。 */
async function buildChunks(article: Article): Promise<
	{ section: string; content: string; embedText: string }[]
> {
	const splitter = new RecursiveCharacterTextSplitter({
		chunkSize: CHUNK_SIZE,
		chunkOverlap: CHUNK_OVERLAP,
		separators: ['\n\n', '\n', '。', '！', '？', '；', '，', ' ', ''],
	});

	const lines = article.body.split(/\r?\n/);
	const sections: { heading: string; text: string }[] = [];
	let heading = '';
	let buf: string[] = [];
	const flush = () => {
		const text = buf.join('\n').trim();
		if (text) sections.push({ heading, text });
		buf = [];
	};
	for (const line of lines) {
		const m = line.match(/^#{2,3}\s+(.+)$/);
		if (m) {
			flush();
			heading = m[1].trim();
			buf.push(line);
		} else {
			buf.push(line);
		}
	}
	flush();
	if (!sections.length) {
		const text = article.body.trim();
		if (text) sections.push({ heading: '', text });
	}

	const out: { section: string; content: string; embedText: string }[] = [];
	const head = [
		article.meta.title ? `标题：${article.meta.title}` : '',
		article.meta.category ? `分类：${article.meta.category}` : '',
		article.meta.tags.length ? `标签：${article.meta.tags.join('、')}` : '',
		article.meta.tech.length ? `技术：${article.meta.tech.join('、')}` : '',
	]
		.filter(Boolean)
		.join('\n');

	for (const sec of sections) {
		const pieces = await splitter.splitText(sec.text);
		for (const piece of pieces) {
			const content = piece.trim();
			if (!content) continue;
			const embedText = `${head}\n章节：${sec.heading}\n\n${content}`.trim();
			out.push({ section: sec.heading, content, embedText });
		}
	}
	return out;
}

/* ---------- 扫盘 / 同步索引 ---------- */

async function scanArticles(): Promise<
	{ abs: string; source: string; collection: Collection; slug: string; size: number; mtimeMs: number }[]
> {
	const root = contentDir();
	const found: {
		abs: string;
		source: string;
		collection: Collection;
		slug: string;
		size: number;
		mtimeMs: number;
	}[] = [];
	for (const collection of COLLECTIONS) {
		const dir = path.join(root, collection);
		let names: string[];
		try {
			names = (await readdir(dir, { withFileTypes: true }))
				.filter((e) => e.isFile() && /\.(md|mdx)$/i.test(e.name))
				.map((e) => e.name)
				.sort();
		} catch {
			continue;
		}
		for (const name of names) {
			const abs = path.join(dir, name);
			try {
				const info = await stat(abs);
				found.push({
					abs,
					source: path.join('src', 'content', collection, name).replace(/\\/g, '/'),
					collection,
					slug: name.replace(/\.(md|mdx)$/i, ''),
					size: info.size,
					mtimeMs: info.mtimeMs,
				});
			} catch {
				/* 单个文件读不动就跳过 */
			}
		}
	}
	return found;
}

interface RagChunkRow {
	id: number;
	source: string;
	url: string;
	title: string;
	section: string;
	collection: string;
	slug: string;
	content: string;
	embedding: string;
}

async function doSyncIndex(onProgress?: (msg: string) => void): Promise<void> {
	const handle = await db();
	const files = await scanArticles();
	const existing = handle
		.prepare('SELECT source, size, mtime_ms, hash FROM rag_files')
		.all() as { source: string; size: number; mtime_ms: number; hash: string }[];
	const known = new Map(existing.map((r) => [r.source, r]));

	const present = new Set(files.map((f) => f.source));
	for (const row of existing) {
		if (!present.has(row.source)) {
			handle.prepare('DELETE FROM rag_chunks WHERE source = ?').run(row.source);
			handle.prepare('DELETE FROM rag_files WHERE source = ?').run(row.source);
		}
	}

	let changed = 0;
	for (const file of files) {
		const prev = known.get(file.source);
		if (prev && prev.size === file.size && Math.abs(prev.mtime_ms - file.mtimeMs) < 1) continue;

		let raw: string;
		try {
			raw = await readFile(file.abs, 'utf8');
		} catch {
			continue;
		}
		const hash = createHash('sha1').update(raw).digest('hex');
		if (prev && prev.hash === hash) {
			// 只是 touched 了一下，内容没变：只更新 stat，不重新嵌入
			handle
				.prepare('UPDATE rag_files SET size = ?, mtime_ms = ?, hash = ? WHERE source = ?')
				.run(file.size, file.mtimeMs, hash, file.source);
			continue;
		}

		const { meta, body } = parseFrontmatter(raw);
		const article: Article = {
			source: file.source,
			collection: file.collection,
			slug: file.slug,
			url: collectionUrl(file.collection, file.slug),
			meta,
			body,
			hash,
		};
		const chunks = await buildChunks(article);
		const vectors = await getEmbeddings().embedDocuments(chunks.map((c) => c.embedText));

		handle.exec('BEGIN');
		try {
			handle.prepare('DELETE FROM rag_chunks WHERE source = ?').run(file.source);
			const ins = handle.prepare(
				`INSERT INTO rag_chunks
					(source, chunk_index, url, title, section, collection, slug, content, embedding)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			for (let i = 0; i < chunks.length; i++) {
				ins.run(
					file.source,
					i,
					article.url,
					meta.title || file.slug,
					chunks[i].section,
					file.collection,
					file.slug,
					chunks[i].content,
					JSON.stringify(vectors[i]),
				);
			}
			handle
				.prepare(
					`INSERT INTO rag_files (source, size, mtime_ms, hash) VALUES (?, ?, ?, ?)
					 ON CONFLICT(source) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, hash = excluded.hash`,
				)
				.run(file.source, file.size, file.mtimeMs, hash);
			handle.exec('COMMIT');
		} catch (err) {
			handle.exec('ROLLBACK');
			throw err;
		}
		changed++;
		onProgress?.(`已索引 ${meta.title || file.slug}`);
	}
	if (changed) {
		// 只有真的变了才打日志，避免每次请求都刷屏
		console.log(`[rag] 索引更新：${changed} 篇内容重新分块/嵌入`);
	}
}

let syncing: Promise<void> | null = null;

/**
 * 把磁盘上的内容同步到 data/rag.db。按 (size, mtime, sha1) 增量：
 * 没改过的文件跳过，改过的重新分块嵌入，删掉的清理。
 * 页面在线编辑会直接改 src/content/**，所以每次检索前都检查一次（35 个 stat，开销可忽略）。
 */
export function syncIndex(onProgress?: (msg: string) => void): Promise<void> {
	if (!syncing) {
		syncing = doSyncIndex(onProgress).finally(() => {
			syncing = null;
		});
	}
	return syncing;
}

/* ---------- 检索 ---------- */

export interface RetrievedChunk {
	content: string;
	title: string;
	section: string;
	url: string;
	source: string;
	collection: string;
	slug: string;
	score: number;
}

function cosine(a: number[], b: number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	if (!na || !nb) return 0;
	return dot / Math.sqrt(na * nb);
}

export async function searchChunks(query: string, topK = DEFAULT_TOP_K): Promise<RetrievedChunk[]> {
	await syncIndex();
	const handle = await db();
	const rows = handle
		.prepare('SELECT id, source, url, title, section, collection, slug, content, embedding FROM rag_chunks')
		.all() as unknown as RagChunkRow[];
	if (!rows.length) return [];

	const qvec = await getEmbeddings().embedQuery(query);
	const scored: RetrievedChunk[] = [];
	for (const row of rows) {
		let vec: number[];
		try {
			vec = JSON.parse(row.embedding) as number[];
		} catch {
			continue;
		}
		scored.push({
			content: row.content,
			title: row.title,
			section: row.section,
			url: row.url,
			source: row.source,
			collection: row.collection,
			slug: row.slug,
			score: cosine(qvec, vec),
		});
	}
	scored.sort((a, b) => b.score - a.score);
	const minScore = Number(process.env.RAG_MIN_SCORE || 0.2);
	return scored.filter((r) => r.score >= minScore).slice(0, Math.max(1, topK));
}

/* ---------- LangChain VectorStore 适配 ---------- */

export class SqliteRagVectorStore extends VectorStore {
	declare embeddings: Embeddings;

	constructor(embeddings: Embeddings) {
		super(embeddings, {});
	}

	_vectorstoreType(): string {
		return 'sqlite-rag';
	}

	async addVectors(vectors: number[][], documents: Document[]): Promise<void> {
		const handle = await db();
		const ins = handle.prepare(
			`INSERT INTO rag_chunks
				(source, chunk_index, url, title, section, collection, slug, content, embedding)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		for (let i = 0; i < documents.length; i++) {
			const doc = documents[i];
			const meta = doc.metadata as Record<string, string>;
			ins.run(
				meta.source || 'manual',
				Date.now() + i,
				meta.url || '',
				meta.title || '',
				meta.section || '',
				meta.collection || '',
				meta.slug || '',
				doc.pageContent,
				JSON.stringify(vectors[i]),
			);
		}
	}

	async addDocuments(documents: Document[]): Promise<void> {
		const vectors = await this.embeddings.embedDocuments(documents.map((d) => d.pageContent));
		await this.addVectors(vectors, documents);
	}

	async similaritySearchVectorWithScore(
		query: number[],
		k: number,
	): Promise<[Document, number][]> {
		const handle = await db();
		const rows = handle
			.prepare('SELECT id, source, url, title, section, collection, slug, content, embedding FROM rag_chunks')
			.all() as unknown as RagChunkRow[];
		const scored: [Document, number][] = [];
		for (const row of rows) {
			let vec: number[];
			try {
				vec = JSON.parse(row.embedding) as number[];
			} catch {
				continue;
			}
			scored.push([
				new Document({
					pageContent: row.content,
					metadata: {
						source: row.source,
						url: row.url,
						title: row.title,
						section: row.section,
						collection: row.collection,
						slug: row.slug,
					},
				}),
				cosine(query, vec),
			]);
		}
		scored.sort((a, b) => b[1] - a[1]);
		return scored.slice(0, Math.max(1, k));
	}
}

export function vectorStore(): SqliteRagVectorStore {
	return new SqliteRagVectorStore(getEmbeddings());
}

export function defaultTopK(): number {
	return Number(process.env.RAG_TOP_K || DEFAULT_TOP_K);
}

/* ---------- 文章列表 / 读取（给工具用） ---------- */

export interface ArticleSummary {
	title: string;
	description: string;
	url: string;
	collection: string;
	slug: string;
	category: string;
	tags: string[];
	pubDate: string;
	tech: string[];
	github: string;
}

export async function listArticles(section?: string): Promise<ArticleSummary[]> {
	const files = await scanArticles();
	const out: ArticleSummary[] = [];
	for (const f of files) {
		if (section && f.collection !== section) continue;
		try {
			const raw = await readFile(f.abs, 'utf8');
			const { meta } = parseFrontmatter(raw);
			out.push({
				title: meta.title || f.slug,
				description: meta.description,
				url: collectionUrl(f.collection, f.slug),
				collection: f.collection,
				slug: f.slug,
				category: meta.category,
				tags: meta.tags,
				pubDate: meta.pubDate,
				tech: meta.tech,
				github: meta.github,
			});
		} catch {
			/* 跳过坏文件 */
		}
	}
	return out;
}

function normalizeRef(ref: string): { collection?: string; slug: string } | null {
	let s = ref.trim();
	if (!s) return null;
	try {
		if (/^https?:\/\//i.test(s)) {
			const u = new URL(s);
			s = u.pathname;
		}
	} catch {
		/* 当普通路径处理 */
	}
	s = s.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '');
	const parts = s.split('/').filter(Boolean);
	if (parts.length >= 2 && (COLLECTIONS as readonly string[]).includes(parts[0])) {
		return { collection: parts[0], slug: decodeURIComponent(parts[1]) };
	}
	if (parts.length === 1) return { slug: decodeURIComponent(parts[0]) };
	return null;
}

export async function readArticle(ref: string): Promise<{
	title: string;
	url: string;
	collection: string;
	category: string;
	tags: string[];
	body: string;
} | null> {
	const norm = normalizeRef(ref);
	if (!norm) return null;
	const files = await scanArticles();
	const hit = files.find(
		(f) => f.slug === norm.slug && (!norm.collection || f.collection === norm.collection),
	);
	if (!hit) return null;
	try {
		const raw = await readFile(hit.abs, 'utf8');
		const { meta, body } = parseFrontmatter(raw);
		return {
			title: meta.title || hit.slug,
			url: collectionUrl(hit.collection, hit.slug),
			collection: hit.collection,
			category: meta.category,
			tags: meta.tags,
			body,
		};
	} catch {
		return null;
	}
}

export function chunkDebug(): Promise<{ count: number }> {
	return db().then((handle) => {
		const row = handle.prepare('SELECT COUNT(*) AS count FROM rag_chunks').get() as { count: number };
		return { count: Number(row?.count || 0) };
	});
}
