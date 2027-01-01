// Bindings, vars and secrets of the Worker. Vars live in wrangler.toml; secrets are set with
// `wrangler secret put` (or .dev.vars locally) and are never committed.
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { MemoryEngine } from "./engine.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** OAuth state (clients, grants, hashed tokens). The library requires this exact name. */
      OAUTH_KV: KVNamespace;
      /** Injected by OAuthProvider for the default handler. */
      OAUTH_PROVIDER: OAuthHelpers;

      // vars
      /** Canonical MCP URL, e.g. https://mcp-commonplace.example.workers.dev/mcp */
      MCP_RESOURCE: string;
      /** Comma-separated numeric GitHub user ids. */
      ALLOWED_GITHUB_IDS: string;
      /** Comma-separated redirect hosts; default "claude.ai,localhost,127.0.0.1". */
      ALLOWED_REDIRECT_HOSTS?: string;
      /** "owner/name" of the private memory repo. */
      MEMORY_REPO: string;
      /** Default "main". */
      MEMORY_BRANCH?: string;
      COMMIT_AUTHOR_NAME?: string;
      COMMIT_AUTHOR_EMAIL?: string;
      /**
       * "on" adds the Workers AI reranker (@cf/baai/bge-reranker-base) to hybrid search. Off by default: it was
       * within noise on the benchmark's dev split, where the decision was made.
       */
      RERANK?: string;
      /** "off" turns off the nightly tidy (src/worker/nightly.ts). On by default. */
      TIDY?: string;

      /** The memory object that does the heavy work (engine.ts). Without it everything runs in the Worker. */
      MEMORY_ENGINE?: DurableObjectNamespace<MemoryEngine>;
      /** "off" keeps requests away from the memory object. */
      USE_MEMORY_ENGINE?: string;

      // v2 optional bindings: hybrid search needs all three; with any missing memory_search is lexical (BM25) only.
      /** Workers AI: embeddings (@cf/baai/bge-small-en-v1.5), and rerank (@cf/baai/bge-reranker-base) if RERANK is "on". */
      AI?: Ai;
      /** Vectorize index, 384 dimensions, cosine. A rebuildable cache; Git stays canonical. */
      VECTORIZE?: VectorizeIndex;
      /** Index bookkeeping (per-file manifests, failure records), kept apart from OAUTH_KV and its write quota. */
      INDEX_KV?: KVNamespace;

      // v3 optional: live run state (docs/runs.md). Without RUNS_DB the run tools answer NOT_CONFIGURED.
      RUNS_DB?: D1Database;
      /** Comma-separated https origins that may read /api/* from a browser; default none. */
      DASHBOARD_ORIGINS?: string;
      /**
       * Optional file storage: the R2 bucket that holds stored files' bytes (docs/setup.md, "File storage").
       * Without it, or without FILE_URL_SECRET, the file tools answer NOT_CONFIGURED.
       */
      FILES?: R2Bucket;

      // Optional rate limiting (Workers Rate Limiting binding); each one left out means no limit there.
      /** Per client IP on /authorize, /callback, /oauth/token and /oauth/register. */
      AUTH_RATE_LIMITER?: RateLimit;
      /** Per GitHub user on /mcp, checked after the token, allowlist and scope checks. */
      MCP_RATE_LIMITER?: RateLimit;

      // secrets
      /** HMAC key (at least 32 characters) for signed upload and download URLs. Only needed with FILES. */
      FILE_URL_SECRET?: string;
      GITHUB_CLIENT_ID: string;
      GITHUB_CLIENT_SECRET: string;
      /** Fine-grained token scoped to the memory repo (Contents read/write, Metadata read). */
      MEMORY_GITHUB_TOKEN: string;
    }
  }
  type Env = Cloudflare.Env;
}

export {};
