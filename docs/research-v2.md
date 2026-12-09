# Research notes for version 2

Checked on 9 December 2026. Every item below was opened at its primary URL during this check. Nothing is cited from memory or from a search snippet alone. Where a page could not confirm a detail, it is listed under [Could not verify](#could-not-verify) and not used.

How the pages were read: each page was fetched and summarised by a small model through a fetch tool, so figures are as that tool reported them. Some pages came from the tool's stored copy, whose own retrieval date was earlier than 9 December (Cloudflare pages between 26 November and 9 December, the arXiv and GitHub pages between September and early December). Before quoting a price or a limit in a release note, open the page again. Prices and free allowances in particular change.

Paraphrase only: no source text is quoted.

## Table of sources

| # | Item | Primary URL | Checked |
|---|---|---|---|
| 1 | MERIT paper (arXiv 2609.05441) | https://arxiv.org/abs/2609.05441 and https://arxiv.org/html/2609.05441v1 | 9 Dec 2026 |
| 1b | STALE (arXiv 2605.06527), related | https://arxiv.org/abs/2605.06527 | 9 Dec 2026 |
| 1c | MEME (arXiv 2605.12477), related | https://arxiv.org/abs/2605.12477 | 9 Dec 2026 |
| 2a | Workers AI bge-small-en-v1.5 | https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/ | 9 Dec 2026 |
| 2b | Workers AI bge-reranker-base | https://developers.cloudflare.com/workers-ai/models/bge-reranker-base/ | 9 Dec 2026 |
| 2c | Workers AI pricing | https://developers.cloudflare.com/workers-ai/platform/pricing/ | 9 Dec 2026 |
| 2d | Vectorize limits | https://developers.cloudflare.com/vectorize/platform/limits/ | 9 Dec 2026 |
| 2e | Vectorize pricing | https://developers.cloudflare.com/vectorize/platform/pricing/ | 9 Dec 2026 |
| 2f | Vectorize querying | https://developers.cloudflare.com/vectorize/best-practices/query-vectors/ | 9 Dec 2026 |
| 2g | Cron Triggers | https://developers.cloudflare.com/workers/configuration/cron-triggers/ | 9 Dec 2026 |
| 2h | Workers limits | https://developers.cloudflare.com/workers/platform/limits/ | 9 Dec 2026 |
| 2i | Agent Memory blog post | https://blog.cloudflare.com/introducing-agent-memory | 9 Dec 2026 |
| 2j | AI Search overview and hybrid search | https://developers.cloudflare.com/ai-search/ and https://developers.cloudflare.com/ai-search/configuration/indexing/hybrid-search/ | 9 Dec 2026 |
| 3a | MCP 2026-07-28 key changes | https://modelcontextprotocol.io/specification/2026-07-28/changelog | 9 Dec 2026 |
| 3b | MCP 2026-07-28 tools | https://modelcontextprotocol.io/specification/2026-07-28/server/tools | 9 Dec 2026 |
| 3c | MCP 2026-07-28 client registration | https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration | 9 Dec 2026 |
| 4a | Letta context repositories | https://www.letta.com/blog/context-repositories | 9 Dec 2026 |
| 4b | Sleep-time compute paper (arXiv 2504.13171) | https://arxiv.org/abs/2504.13171 | 9 Dec 2026 |
| 4c | Zep paper (arXiv 2501.13956) | https://arxiv.org/abs/2501.13956 and https://arxiv.org/pdf/2501.13956 | 9 Dec 2026 |
| 4d | Graphiti repository | https://github.com/getzep/graphiti | 9 Dec 2026 |
| 4e | LongMemEval repository, paper and dataset card | https://github.com/xiaowu0162/LongMemEval, https://arxiv.org/abs/2410.10813, https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned | 9 Dec 2026 |
| 4f | LoCoMo repository, licence and paper | https://github.com/snap-research/locomo, https://raw.githubusercontent.com/snap-research/locomo/main/LICENSE.txt, https://arxiv.org/abs/2402.17753 | 9 Dec 2026 |
| 5a | BGE small model card | https://huggingface.co/BAAI/bge-small-en-v1.5 | 9 Dec 2026 |
| 5b | Xenova ONNX files | https://huggingface.co/Xenova/bge-small-en-v1.5/tree/main/onnx | 9 Dec 2026 |

## 1. MERIT

**Claim we wanted to cite:** stale or updated facts are where memory systems fail, and update-on-write beats embedding-only retrieval.

**Found.** MERIT is real. It stands for Memory Evaluation for Realistic Instrumented Tasks. The paper is "When Does Memory Help? A Cost-Aware Evaluation of Long-Term Memory in Tool-Using LLM Agents", arXiv:2609.05441, by Shweta Mishra and Shashank Mishra (https://arxiv.org/abs/2609.05441). Note that the abstract page gives a submission date of 26 July 2026, which does not fit an id beginning 2609 (September 2026). We could not resolve this, so cite the arXiv id and title, not a month.

**What it says.** It is a benchmark and harness for tool-using agents rather than a recall test of dialogue history. It has three task domains, a difficulty ladder that ends in recall of updated facts, controlled memory corruption, and token and dollar metering per memory operation. Across 23,440 scored episodes, memory lifted success on dependent tasks from 0.00 to between 0.55 and 1.00. Embedding retrieval handled updated facts unreliably, and agents used a correctly retrieved latest value only about 55% of the time. Stores that update facts on write (a structured fact store, and LLM summarisation) stayed between 0.70 and 1.00 on the hard tier. A hybrid of the fact store and embedding retrieval did worse than the fact store alone. Full replay was never the most cost-effective option.

**Does it support our claim?** Partly, and the wording matters.

- Supported: on the hardest tier (updated facts), update-on-write conditions beat embedding-only retrieval in every cell the paper lists, across the three models it tests, with paired contrasts that were statistically significant (sections 5.2 and 5.7 of the HTML version). Embedding-only retrieval was the one architecture that collapsed there.
- Not supported: a general claim that update-on-write beats embedding retrieval. On the easy and medium tiers, embedding retrieval beat the LLM-extraction store in several cells, and it had the best cost-adjusted utility in one domain.
- Not tested: retrieval that carries timestamps, provenance or validity windows. The paper does not show that update-on-write is the only fix, and it does not test a retrieval system with recency signals.
- Scope: one implementation per family, three synthetic domains, 10 arcs per cell, and a single-cell spot-check on a newer model.

**Safe wording for the README:** "A 2026 benchmark (MERIT, arXiv 2609.05441) found embedding-only retrieval unreliable on updated facts and stores that update on write more reliable on that tier, using synthetic tasks and one implementation per approach."

**Related, also verified.**

- STALE (arXiv:2605.06527, Chao, Bai, Sheng, Li, Sun, submitted 7 May 2026) is a benchmark of 400 conflict scenarios and 1,200 queries about whether agents revise stored memories when later evidence contradicts them without saying so. The best model it tested reached 55.2% overall. Its prototype strengthens revision at write time. The abstract page does not use the term update-on-write.
- MEME (arXiv:2605.12477, Jung, Rubinstein, Uselis, Yun, Oh) evaluates multi-entity and evolving memory across six memory systems, and reports that dependency reasoning (when one fact changes, what else changes) was very poor in the default setup even where plain retrieval was adequate.

## 2. Cloudflare

### 2a. `@cf/baai/bge-small-en-v1.5` (Workers AI)

- Output: 384 dimensions per text.
- Input limit: 512 tokens per text. Input is a string or an array of strings. Batch use goes through an asynchronous batch API marked beta.
- Pooling: an option, `mean` (default) or `cls`. The page says `cls` gives more accurate embeddings on larger inputs and that `cls` and `mean` embeddings are not compatible with each other.
- Output shape: `data[]` of embeddings, a `shape[]` array and the `pooling` used.
- Price: $0.0202 per million input tokens on the model page; the pricing page lists $0.020 per million input tokens and 1,841 neurons per million input tokens.

### 2b. `@cf/baai/bge-reranker-base`

- Input: `query` (string, at least one character), `contexts` (array of objects each with a `text` field) and optional `top_k` (integer, at least 1).
- Output: a `response` array of ranked results that refer back to contexts by index and carry a relevance score. The page says the score can be mapped to a float between 0 and 1 with a sigmoid. It does not list the per-entry field names; the full schema is linked as a separate file.
- Price: $0.00311 per million input tokens on the model page; the pricing page lists $0.003 per million and 283 neurons per million. The page states no request or token limits and points to the limits page.

### Workers AI free allocation

10,000 neurons a day, reset at 00:00 UTC. Beyond that, on Workers Paid, $0.011 per 1,000 neurons. By our arithmetic from the figures above (not stated by Cloudflare), 10,000 neurons is about 5.4 million bge-small input tokens a day, far above what one person's memory repo needs.

### 2c. Vectorize

- Dimensions: up to 1,536 per vector, stored as 32-bit floats. 384 fits easily.
- Vector id: up to 64 bytes. Our own ids (`path#lineId@hash`) can be longer than that, which is why the Worker stores a hash of the id as the Vectorize id and keeps the full id in metadata.
- Metadata indexes: up to 10 per index, 64 bytes of indexed data per vector each. 10 KiB of metadata per vector.
- topK: up to 50 when values or metadata are returned, up to 100 when neither is. The query page gives a default of 5 and a `returnMetadata` default of `none`.
- Scale: 20,000,000 vectors per index; upsert batches of 1,000 from a Worker.
- Free tier: 5 million stored vector dimensions and 30 million queried vector dimensions a month, and 100 indexes. By our arithmetic, 5 million stored dimensions is about 13,000 vectors of 384 dimensions. Workers Paid includes 10 million stored and 50 million queried dimensions a month.

### 2d. Cron Triggers

Declared in Wrangler as `triggers.crons` (in TOML, `[triggers]` with `crons = [...]`), handled by a `scheduled(controller, env, ctx)` export. Five-field cron syntax, UTC only. Changes can take up to 15 minutes to propagate. The Workers limits page gives 5 cron triggers per account on the free plan and 1,000 on paid, and the same 10 ms CPU limit for free-plan cron invocations as for requests. 50 subrequests per invocation on free, 10,000 on paid.

### 2e. Cloudflare Agent Memory (blog post, 17 April 2026, Tyson Trautmann and Rob Sutter)

A managed service, in private beta at the time of the post. Memories are classified as facts, events, instructions and tasks. Ingestion is mostly a bulk step when a harness compacts its context; each message has a content-addressed id so re-ingesting is idempotent; an LLM extraction pass is followed by a verifier that passes, corrects or drops each item. Retrieval runs five channels in parallel (stemmed full-text search, exact fact-key lookup, raw message search, direct vector search, and a vector search over a hypothetical answer) and merges them with Reciprocal Rank Fusion using per-channel weights, with fact-key matches weighted highest. Facts and instructions have normalised topic keys, and a new memory with the same key supersedes the old one, leaving a version chain rather than deleting it. Storage is a SQLite-backed Durable Object per profile, with vectors in Vectorize.

We use it as a reference design only. It is a private beta service with an LLM in the write path; ours is a library with no model in the write path.

### 2f. Cloudflare AI Search

A managed search service available on all plans. Hybrid search runs vector and keyword search in parallel and is on by default. The keyword score is a raw BM25 score. The default fusion method is Reciprocal Rank Fusion (`rrf`), with `max` as the alternative. Reranking with a cross-encoder is optional and off by default. Per-result scores expose vector and keyword ranks. We use it as a reference for the shape of hybrid retrieval, not as a dependency.

## 3. MCP specification 2026-07-28 against 2025-11-25

All from the specification's own key-changes page unless stated.

- **Stateless requests.** Protocol-level sessions and the `Mcp-Session-Id` header are removed from Streamable HTTP, and the `initialize` handshake is gone. Every request carries its protocol version and client capabilities in `_meta`. A version mismatch returns `UnsupportedProtocolVersionError`.
- **`server/discover`.** Servers must implement it to advertise supported versions, capabilities and identity. Clients may call it first, or use it as a compatibility probe on stdio.
- **Cache hints.** Results from `server/discover`, `tools/list`, `prompts/list`, `resources/list`, `resources/read` and `resources/templates/list` must carry `ttlMs` (a freshness hint in milliseconds) and `cacheScope` (`public` or `private`).
- **Deterministic tool order.** Servers should return tools from `tools/list` in a deterministic order.
- **`outputSchema` and `structuredContent`.** Both are in the tools page. If an `outputSchema` is given, the server must return structured results that conform to it and clients should validate. A tool that returns structured content should also return the serialised JSON in a text block, for compatibility. The 2026-07-28 change is that schemas may use any JSON Schema 2020-12 keywords and `structuredContent` may be any JSON value. The changelog does not say these fields are new in this revision, so do not describe them as such.
- **Result type.** All results carry a required `resultType` field; clients treat results from older servers that omit it as complete.
- **Client registration.** Dynamic Client Registration is deprecated in this revision in favour of Client ID Metadata Documents (CIMD), though it stays available for at least twelve months and for backwards compatibility. Clients that support everything should try pre-registration first, then CIMD where the authorisation server advertises `client_id_metadata_document_supported`, then DCR.
- **RFC 9207.** Authorisation servers should include the `iss` parameter in authorisation responses, and clients must validate a present `iss` against the recorded issuer before redeeming the code.
- **Also relevant.** Roots, Sampling and Logging are deprecated. Server-initiated requests are replaced by a multi round-trip pattern. Resource not found changes from error code -32002 to -32602. Standard request headers `Mcp-Method` and `Mcp-Name` are required on Streamable HTTP POSTs.

## 4. Memory-system references and benchmarks

### 4a. Letta context repositories and sleep-time compute

Letta's post of 12 February 2026 describes context repositories: an agent's memory stored as files in a git-backed repository on the local filesystem, every change versioned with a commit message, each subagent working in its own git worktree and merged back with ordinary git conflict resolution. It also describes a background sleep-time reflection process that reviews recent conversations in its own worktree and merges back automatically.

The "sleep-time compute" paper (arXiv:2504.13171, Lin, Snell, Wang, Packer, Wooders, Stoica, Gonzalez, submitted 17 April 2025) is about a different thing: reasoning offline over a context before any question arrives, to cut test-time compute. It reports roughly 5 times less test-time compute for the same accuracy on its modified reasoning benchmarks. It is not about memory hygiene, so only the name carries over to our consolidation pass.

### 4b. Graphiti and Zep: bi-temporal facts

The Zep paper (arXiv:2501.13956, Rasmussen, Paliychuk, Beauvais, Ryan, Chalef) describes two timelines. Timeline T is the order in which things happened in the world; timeline T prime is the order in which the system ingested them, which serves the usual purpose of database auditing. Facts, stored on graph edges, carry two timestamps on each timeline: when the fact was created and expired in the system (transaction time), and when it became and stopped being true (valid time). When new information contradicts an overlapping existing fact, an LLM comparison sets the older fact's invalid time to the new fact's valid time, so the newer information takes priority. The paper's appendix names the valid-time fields `valid_at` and `invalid_at`. The Graphiti README (Apache-2.0) confirms explicit bi-temporal tracking with automatic invalidation, and says old facts are invalidated rather than deleted.

### 4c. LongMemEval

Paper: "LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory", arXiv:2410.10813 (Wu, Wang, Yu, Zhang, Chang, Yu), ICLR 2025, 500 questions testing five long-term memory abilities. The repository is under the MIT licence. The cleaned dataset on Hugging Face (`xiaowu0162/longmemeval-cleaned`) declares MIT and gives no further terms of use. On those pages alone, a small subset could be redistributed with the MIT notice. We did not check whether the conversation material inside the dataset carries terms from its upstream sources, so this is not a clearance.

### 4d. LoCoMo

Paper: "Evaluating Very Long-Term Conversational Memory of LLM Agents", arXiv:2402.17753 (Maharana, Lee, Tulyakov, Bansal, Barbieri, Fang), ACL 2024. The repository releases ten conversations in `data/locomo10.json`. The repository's `LICENSE.txt` is the Creative Commons Attribution-NonCommercial 4.0 licence: sharing and adapting are allowed for non-commercial purposes only, with attribution. So a subset must not be copied into this MIT repository without carrying that restriction, and we do not redistribute any.

## 5. BGE

From the `BAAI/bge-small-en-v1.5` model card:

- Query instruction for short-query-to-passage retrieval: "Represent this sentence for searching relevant passages: " with a trailing space (named here only as a literal setting, not a quotation of prose). Passages get no instruction. The card says omitting the instruction costs only slightly.
- Pooling: CLS, meaning the last hidden state of the first token.
- 384 dimensions, 512 token maximum, MIT licence.
- Normalise embeddings. The card says similarity scores for this model sit roughly between 0.6 and 1, so only the order matters, not absolute thresholds.

From the `Xenova/bge-small-en-v1.5` repository, `onnx/` folder: `model.onnx` 133 MB, `model_quantized.onnx` 34 MB, `model_int8.onnx` and `model_uint8.onnx` 33.8 MB each, `model_fp16.onnx` 66.7 MB, `model_q4.onnx` 61.5 MB, `model_q4f16.onnx` 36.2 MB and `model_bnb4.onnx` 60.1 MB. The folder totals 459 MB, so a loader should fetch one file, not the folder.

## How this shaped the design

Only where a finding changed or confirmed a decision in DESIGN section 7.

- **Closing facts at write time (7.3).** MERIT's hard tier is the evidence that updated facts break embedding-only retrieval, and that stores updating on write held up. We did not take its whole message: the hybrid in MERIT did worse than the fact store alone, which is why `memory_search` filters out superseded and expired lines before any fusion (7.4) rather than hoping ranking hides them. MERIT does not test validity windows, so our own benchmark's stale-facts suite (7.5) is what has to show the effect on this system.
- **Same-key supersession (7.2, 7.3).** Agent Memory's normalised topic keys and non-destructive version chains match our `key:` and `supersedes:` design. Zep's rule that the older fact's end is set to the newer fact's start is the same rule as ours (`until` is exclusive and equals the successor's `from`). Our valid time is `from` and `until`; our transaction time is the Git history, so no extra fields are needed for it.
- **No model in the write path.** Agent Memory and Zep both use an LLM to extract and invalidate. We keep it deterministic and let the agent supply the key, which is a choice of ours, not something the sources require.
- **Hybrid retrieval with RRF (7.4).** AI Search (BM25 plus vector, RRF by default, optional reranker off by default) and Agent Memory (RRF across several channels) both fuse by rank, and both treat reranking as optional. That matches RRF with k of 60 and an optional rerank.
- **CLS pooling in the Worker (7.4).** The Workers AI default is mean pooling, but BGE's card says CLS, and the two are not compatible. The Worker therefore passes `pooling: "cls"` and the Node embedder uses CLS too, so vectors from both sides can be compared. Without this, the index built in Node and the queries in the Worker would disagree silently.
- **Query instruction (7.4).** Queries get the BGE instruction and passages do not.
- **Hashed Vectorize ids and no metadata index (7.4, 7.8).** The 64-byte id limit is why the Vectorize id is a hash with the full id in metadata. The topK limit of 50 when metadata is returned means a path-prefix filter applied after the query can return fewer than the requested number, which is why the lexical channel stays on.
- **Sleep-time consolidation as a pull request (7.6).** Letta's git-backed memory and background reflection are the precedent for a quiet maintenance pass over a Git repo. Letta merges automatically; we deliberately do not, and consolidation only ever opens a pull request.
- **Benchmark data (7.5).** LoCoMo's non-commercial licence is why we build our own fictional corpus and do not copy it. LongMemEval and LoCoMo remain things to cite, not things to bundle.
- **Protocol work (7.9).** Deterministic tool order, `outputSchema` plus `structuredContent` with a text copy, and cache hints are all directly in the new revision. The spec's move from DCR to CIMD runs against our decision to keep CIMD off (DESIGN section 3); that decision stands for now, and DCR is still permitted for backwards compatibility.
- **Cron Triggers.** Considered for index upkeep and available on the free plan, but the research did not drive the choice: the Worker fills the index from searches and writes instead, so there is no scheduled job to deploy or explain.

## Could not verify

- **MERIT's submission date.** The abstract page states 26 July 2026 while the identifier implies September 2026. We cite the id and title only.
- **The general claim "update-on-write beats embedding-only retrieval".** Not supported as stated. See section 1 for what is.
- **Whether Workers AI serves bge-small at full precision.** The local embedder loads the 34 MB quantised weights (`q8`), so local and Worker vectors may differ slightly. We found no Cloudflare page stating the precision it serves. Resolved on 9 December 2026 by the live check: on 60 lines the two agree to a cosine similarity of 0.993 or more.
- **What Workers AI does with text beyond 512 tokens.** The page states the limit but not whether longer input is truncated or rejected. Memory lines are capped at 2,000 characters, which can approach the limit.
- **Reranker response field names.** The page says results refer to contexts by index and carry a score, but does not list the per-entry fields. The Worker code assumes `id` and `score`. Resolved on 9 December 2026: the live check scored every query through the real Workers AI reranker with these fields.
- **Vectorize queried-dimension accounting.** We did not find how queried dimensions are counted per query, so we make no estimate of monthly query cost beyond the stored-vector figure.
- **The AI Search limits and pricing page.** Not opened; the overview gives no numbers, and we quote none.
- **Whether `workers-oauth-provider` 1.4.0 returns the RFC 9207 `iss` parameter.** The specification says authorisation servers should; we did not inspect the library for it.
- **The licence of the material inside LongMemEval and LoCoMo.** Only the repository and dataset-card licences were read.
- **The Zep paper's created and expired field names.** The paper names two transaction-time timestamps and two valid-time timestamps; the Appendix uses `valid_at` and `invalid_at` only. We do not state names for the other two.
