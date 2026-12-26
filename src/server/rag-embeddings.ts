import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { Embeddings } from '@langchain/core/embeddings';
import { dataDir } from './agent-paths';

// 本地嵌入模型：BGE-small-zh-v1.5（512 维，中文检索效果好，量化后很小）。
// 用 @huggingface/transformers（Transformers.js）在 Node 里跑 ONNX，不依赖任何
// 额外的远程 key —— 站点目前只有 DEEPSEEK_API_KEY，而 DeepSeek 没有提供 embeddings 接口。
//
// 模型文件缓存在 data/models/（而不是 node_modules）：重发布是 `npm ci`，
// 会删掉重建 node_modules，缓存放那儿等于每次部署都要重新下几十 MB。
const DEFAULT_MODEL = 'Xenova/bge-small-zh-v1.5';

// BGE 系列做检索时的推荐查询前缀：短 query 加它以后和长文档的向量空间更对齐。
// 文档侧**不加**（加了反而会让两边的分布错开）。
const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

const EMBED_BATCH = 8;

type Extractor = (texts: string | string[], opts: Record<string, unknown>) => Promise<unknown>;

let extractorPromise: Promise<Extractor> | null = null;

async function getExtractor(): Promise<Extractor> {
	if (!extractorPromise) {
		extractorPromise = (async () => {
			const model = process.env.EMBEDDING_MODEL || DEFAULT_MODEL;
			const cacheDir = path.join(dataDir(), 'models');
			await mkdir(cacheDir, { recursive: true });

			// 动态 import：@huggingface/transformers 会带出 onnxruntime-node 的原生绑定，
			// 顶层静态 import 在构建/没装好原生绑定的环境里会让整个模块加载失败。
			// astro.config.mjs 里把这两个包标成了 SSR external（见 vite.ssr.external）。
			const tf = await import('@huggingface/transformers');
			tf.env.cacheDir = cacheDir;
			tf.env.allowRemoteModels = true;

			const pipe = await tf.pipeline('feature-extraction', model, {
				// q8 量化版（model_quantized.onnx），体积和 CPU 速度都合适
				dtype: 'q8',
			});
			return pipe as unknown as Extractor;
		})().catch((err) => {
			extractorPromise = null;
			throw err;
		});
	}
	return extractorPromise;
}

function toVectors(out: unknown, expected: number): number[][] {
	// pipeline 通常返回 Tensor，有 .tolist()；单条文本有时是一维数组，统一成二维。
	const raw = out as { tolist?: () => unknown };
	const list = raw && typeof raw.tolist === 'function' ? raw.tolist() : out;
	if (!Array.isArray(list)) throw new Error('嵌入模型返回了无法解析的结果');
	const rows = typeof list[0] === 'number' ? [list as number[]] : (list as number[][]);
	if (rows.length !== expected) {
		throw new Error(`嵌入模型返回 ${rows.length} 条向量，期望 ${expected} 条`);
	}
	return rows.map((r) => r.map((n) => Number(n)));
}

async function embedTexts(texts: string[]): Promise<number[][]> {
	if (!texts.length) return [];
	const extractor = await getExtractor();
	const vectors: number[][] = [];
	for (let i = 0; i < texts.length; i += EMBED_BATCH) {
		const batch = texts.slice(i, i + EMBED_BATCH);
		const out = await extractor(batch, {
			// BGE 用 CLS pooling + L2 归一化，之后余弦相似度就等价于点积
			pooling: 'cls',
			normalize: true,
		});
		vectors.push(...toVectors(out, batch.length));
	}
	return vectors;
}

/** 给 LangChain 的 Embeddings 适配器，VectorStore 可以直接吃它。 */
export class LocalBgeEmbeddings extends Embeddings {
	constructor() {
		super({});
	}

	async embedDocuments(texts: string[]): Promise<number[][]> {
		return embedTexts(texts);
	}

	async embedQuery(text: string): Promise<number[]> {
		const [v] = await embedTexts([QUERY_PREFIX + text]);
		return v;
	}
}

/** 预热：把模型加载进内存（同时让首次请求不必等 cold start）。 */
export async function warmEmbeddings(): Promise<void> {
	await getExtractor();
}

export function embeddingModelName(): string {
	return process.env.EMBEDDING_MODEL || DEFAULT_MODEL;
}
