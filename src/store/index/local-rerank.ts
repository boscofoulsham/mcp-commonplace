// Node-only cross-encoder: BAAI's bge-reranker-base, the model behind the Worker's optional rerank (Workers AI
// @cf/baai/bge-reranker-base), as ONNX through transformers.js. It exists so the benchmark can measure rerank.
//
// One difference from production: these are the int8-quantised weights (onnx/model_quantized.onnx, 279 MB, plus a
// 17 MB tokenizer), while Workers AI runs the model unquantised, so rerank numbers measured here describe
// production closely but not exactly.
//
// Model files share the embedder's cache folder and conventions (src/store/index/local.ts): owner-only (0700),
// created on first use, the commit pinned. Like the embedder, transformers.js is imported lazily, so nothing loads
// until the first rerank, and the Worker never imports this file.
import { join } from "node:path";
import type { Reranker } from "../../core/types.ts";
import { defaultCacheDir, ensurePrivateDir } from "./local.ts";

export const LOCAL_RERANK_MODEL = "Xenova/bge-reranker-base";
/**
 * The model repo commit the local reranker loads (huggingface.co/api/models/Xenova/bge-reranker-base, "sha", last
 * modified 30 June 2025). Pinned for the same reason as LOCAL_MODEL_REVISION: moving it is a deliberate edit,
 * followed by a benchmark run.
 */
export const LOCAL_RERANK_REVISION = "280bcc27a84e0b898c251e06fddb25171bd9b101";

/** Tokenizer called on (query, passage) pairs: `texts[i]` is paired with `text_pair[i]`. */
interface PairTokenizer {
  (texts: string[], opts: { text_pair: string[]; padding: true; truncation: true }): unknown;
}

/** A sequence-classification model: one row of logits per input pair. bge-reranker has a single relevance logit. */
interface PairClassifier {
  (inputs: unknown): Promise<{ logits: { dims: number[]; data: ArrayLike<number | bigint> } }>;
}

interface Loaded {
  tokenizer: PairTokenizer;
  classifier: PairClassifier;
}

export interface LocalRerankerOptions {
  /** Where model files are cached. Default `<defaultCacheDir()>/models`, shared with the local embedder. */
  modelDir?: string;
  /** (query, passage) pairs per forward pass. Default 16. */
  batchSize?: number;
}

export class LocalReranker implements Reranker {
  readonly model = LOCAL_RERANK_MODEL;
  private readonly modelDir: string;
  private readonly batchSize: number;
  private loaded?: Promise<Loaded>;

  constructor(opts: LocalRerankerOptions = {}) {
    this.modelDir = opts.modelDir ?? join(defaultCacheDir(), "models");
    this.batchSize = Math.max(1, Math.floor(opts.batchSize ?? 16));
  }

  /**
   * Loads the tokenizer and model now (downloading them on first use) instead of on the first rerank. The
   * benchmark calls it to decide whether hybrid+rerank can run; it rejects with the reason when it cannot.
   */
  async ready(): Promise<void> {
    await this.load();
  }

  private load(): Promise<Loaded> {
    this.loaded ??= (async () => {
      let tf: typeof import("@huggingface/transformers");
      try {
        tf = await import("@huggingface/transformers");
      } catch (e) {
        throw new Error(
          `The local reranker needs the optional package @huggingface/transformers, which could not be loaded (${e instanceof Error ? e.message : String(e)}). Install it with "npm install @huggingface/transformers".`,
          { cause: e },
        );
      }
      await ensurePrivateDir(this.modelDir);
      // cache_dir per call rather than tf.env.cacheDir, so loading the reranker never moves the embedder's cache.
      const common = { revision: LOCAL_RERANK_REVISION, cache_dir: this.modelDir };
      const [tokenizer, classifier] = await Promise.all([
        tf.AutoTokenizer.from_pretrained(this.model, common),
        // q8: onnx/model_quantized.onnx. The other small file, model_int8.onnx, is the same size and scheme.
        tf.AutoModelForSequenceClassification.from_pretrained(this.model, { ...common, dtype: "q8" }),
      ]);
      return { tokenizer: tokenizer as unknown as PairTokenizer, classifier: classifier as unknown as PairClassifier };
    })();
    // A failed load must not be cached: the next call tries again.
    this.loaded.catch(() => {
      this.loaded = undefined;
    });
    return this.loaded;
  }

  /**
   * One relevance score per text, same order: the model's raw logit for (query, text), higher is more relevant.
   * Workers AI returns the same kind of score (a sigmoid maps it to 0..1), and searchMemory rescales scores within
   * the reranked head, so only their order matters. Throws when the model returns the wrong shape or a non-finite
   * score, which searchMemory turns into its "reranker failed" fallback.
   */
  async rerank(query: string, texts: string[]): Promise<number[]> {
    if (texts.length === 0) return [];
    const { tokenizer, classifier } = await this.load();
    const out: number[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const inputs = tokenizer(new Array<string>(batch.length).fill(query), { text_pair: batch, padding: true, truncation: true });
      const { logits } = await classifier(inputs);
      const [rows, cols] = logits.dims;
      if (logits.dims.length !== 2 || rows !== batch.length || cols !== 1) {
        throw new Error(`unexpected reranker output shape [${logits.dims.join(", ")}] for ${batch.length} pairs`);
      }
      for (let r = 0; r < rows; r++) {
        const s = Number(logits.data[r]);
        if (!Number.isFinite(s)) throw new Error(`the reranker returned a non-finite score for pair ${i + r}`);
        out.push(s);
      }
    }
    return out;
  }
}
