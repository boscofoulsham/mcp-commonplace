# Upgrading a v1 server to v2

For the person who runs the server: you deployed mcp-commonplace v1 with Wrangler following [setup.md](setup.md), and you want v2. You are comfortable with a terminal, `git` and `npx wrangler`, and you do not need to read any code.

The short version: the upgrade is a pull and a deploy. Your memory files do not change, your clients keep working, and the new search needs three optional Cloudflare bindings (Workers AI, a Vectorize index and a KV namespace for the index) that you can add now, later or never. Rolling back is a redeploy.


## What changes and what does not

**Does not change**

- **Your data.** Memory stays as plain Markdown in your private repo. Every v1 file parses as before and nothing is rewritten by the upgrade; two behaviours differ, for lines dated in the future and for comments that already use v2 field names (see **Dated lines** under Changes). v2 only adds optional fields to the comment at the end of a fact line; see [memory-format.md](memory-format.md#v2-metadata).
- **Your auth and secrets.** The GitHub OAuth app, the storage token, the allowlist and the KV namespace are untouched. You do not re-sign-in any client.
- **Your setup.** Same `wrangler.local.toml`, same deploy command. Code from v3 on also wants two new blocks in that file, for `memory_brief` (step 4).
- **Tool names and inputs.** Every v1 tool keeps its name, its input fields and its output fields.

**Changes**

- **A new tool**, `memory_supersede`, which closes an old fact and records its replacement in one commit, so a changed fact no longer sits beside its outdated twin.
- **New optional inputs**: `as_of` on `memory_search` and `memory_read`, and `include_history` and `mode` (`lexical` or `hybrid`) on `memory_search`. Leave them out and you get today's facts.
- **Stricter writes.** Some writes v1 accepted are now refused or held back: `memory_append` holds back a second current value for the same `key:` and refuses `until`, `supersedes`, `superseded_by`, `id`, an `at:` other than today and a `from:` after today; `memory_write` and `memory_str_replace` refuse an edit that leaves a current line no longer current, unless it is a valid supersede, and both refuse new lines (including in a new file) that start after today by `from:` or `at:`. Every write also refuses a fact line whose comment holds an `id`, `supersedes`, `superseded_by`, `at`, `from` or `until` value that is not a valid line id or real `YYYY-MM-DD` date, or that writes one of those fields or `key` twice (see [memory-format.md](memory-format.md#fields)); reads ignore such a value, so a v1 line with one (`<!-- at: 5pm -->`, say) still loads, but a whole-file edit to its file is refused until the line is fixed. See [SECURITY.md](../SECURITY.md#v2-hybrid-search-and-consolidation).
- **New output fields**: line ids, keys, `until` and `superseded_by`, and per-result channel scores in `structuredContent`; `memory_read` text also marks lines that are not current on the `as_of` date with `[not current on DATE: reason]`, so copy the text before that marker into `memory_str_replace`.
- **Dated lines.** v2 treats a line's `at:` as the day it became true. v1's `memory_append` kept a date a client supplied, so a v1 line whose `at:` is after today is left out of search until that date; pass `include_history` or `as_of` to see it. A v1 line whose comment already holds a v2 field name (`key:`, `id:`, `from:`, `until:`, `supersedes:` or `superseded_by:`) is now read as metadata: `<!-- until:2025-06-30 -->` hides the line, for example. A quick check before you upgrade, in your memory repo: `grep -rhoE 'at:[[:space:]]*20[0-9]{2}-[0-9]{2}-[0-9]{2}' --include='*.md' . | tr -d ' ' | sort | tail -3` shows the latest dates, and `grep -rnE '<!--(.*[[:space:]])?(key|id|from|until|supersedes|superseded_by):' --include='*.md' .` lists comments that already use v2 field names (it may list a few false positives).
- **Better search without any new binding.** With no Cloudflare AI or Vectorize binding, `memory_search` is still lexical, now BM25 instead of v1's token overlap.
- **Hybrid search with the three optional bindings** (below): meaning-based matching fused with keyword matching.
- **Protocol.** Clients on the 2025-11-25 protocol keep working. v2 adds the newer 2026-07-28 details where the SDK supports them (stable tool order, `outputSchema` with `structuredContent`, cache hints); the table of what is and is not supported is in [spec-support.md](spec-support.md).
- **Two extra commands** you can run on your own machine: `reindex` and `consolidate` (see below).

Cost: request and KV use still fit the Workers and KV free plans. CPU does not always: measured on Workers, ordinary searches take about 4 to 5 ms once the Worker is warm, but the first search after a write takes about 47 ms and each index-filling pass about 25 ms, over the free plan's 10 ms (see the README's [Limits](../README.md#limits)). Hybrid search uses Workers AI and Vectorize, which have their own free allowances (10,000 neurons a day for Workers AI, and 5 million stored vector dimensions, about 13,000 lines of memory, for Vectorize, as checked on 9 December 2026; see [research-v2.md](research-v2.md#2-cloudflare)). Check Cloudflare's pages for current numbers before you rely on them.

## Step by step

All commands run from your clone of `mcp-commonplace`, with the `wrangler.local.toml` you made during setup.

### 1. Pull

```sh
git pull
```

To pin the exact release instead of the latest `main`, check out its tag: `git checkout v2.0.0`.

### 2. Install and check

```sh
npm ci
npm run check
```

`npm run check` runs the type check, the linter and the tests. It should finish without errors. If it does not, stop here: do not deploy a tree that fails its own checks, and see Rollback.

`npm ci` also installs the local embedding library, which only the command-line tools use; the Worker does not bundle it.

### 3. Optional: turn on hybrid search

Skip this step and v2 runs with lexical (BM25) search only, which is still an improvement on v1. You can come back to it at any time.

Create the index. 384 dimensions and cosine are what the `bge-small-en-v1.5` embedding model produces; no metadata index is needed:

```sh
npx wrangler vectorize create mcp-commonplace-memory --dimensions=384 --metric=cosine
npx wrangler kv namespace create INDEX_KV
```

The second command creates a KV namespace just for the index's bookkeeping and prints its id. It is separate from `OAUTH_KV` on purpose, so index writes can never use up the daily KV writes that sign-ins need.

Then add the three blocks to your **`wrangler.local.toml`**. The new template (`wrangler.toml`) carries them commented out, but your local copy was made before v2, so it will not have them. Copy the three blocks from the bottom of `wrangler.toml`, remove the leading `#` from each line and put in the `INDEX_KV` id:

```toml
[ai]
binding = "AI"

[[vectorize]]
binding = "VECTORIZE"
index_name = "mcp-commonplace-memory"

[[kv_namespaces]]
binding = "INDEX_KV"
id = "<index-kv-namespace-id>"
```

All three bindings are needed. With any one missing the Worker stays lexical.

`INDEX_KV` records which lines of each file are indexed (keys starting `idx:`), the last repo commit that was fully indexed (`retrieval:head`) and, for a file that keeps failing to index, a short failure record (`idx-failed:<path>`, expires after 30 days). That is about one KV write per file changed. Rerank stays off unless you also add `RERANK = "on"` under `[vars]`. The benchmark measured a local int8 copy of the same model ([results](../bench/results/latest.md)); Workers AI's unquantised model is not measured, so it is your call.

### 4. Deploy

If you pulled the latest `main` (v3) rather than the v2 tag, your `wrangler.local.toml` also needs the memory object, or the server will not offer `memory_brief`, and the `[triggers]` block for the nightly job. Run `scripts/setup.sh`, which adds both, keeps your settings and deploys. Or copy the `[[durable_objects.bindings]]`, `[[migrations]]` and `[triggers]` blocks from `wrangler.toml` into your file and deploy as below. The object is in use from that deploy on. To create it first and switch over later, put `USE_MEMORY_ENGINE = "off"` under `[vars]` in your file before you deploy.

```sh
npx wrangler deploy -c wrangler.local.toml
```

To see what would be uploaded first, add `--dry-run`. Then run the checks from setup step 11:

```sh
curl -i https://<worker>/mcp
```

Expect `HTTP/2 401` with a `WWW-Authenticate` header, exactly as before. A `500` with `server_not_configured` means a setting is missing; run `npx wrangler tail -c wrangler.local.toml` and read the setting names (never values) in the log.

### 5. Let the index fill itself, and check it

You do not run anything. A freshly deployed Worker has an empty index, so it fills it in small steps:

- The first `memory_search` after the deploy starts a background pass. A pass makes at most 900 calls to Cloudflare's services (Workers Free allows 1,000 per invocation), indexes at most 2,500 new lines, and stops starting new files after about a minute and a half. A repo of 80 files and 2,000 lines should therefore need one or two passes. A new pass starts with a search, no more than once a minute, and with the nightly job if you have the `[triggers]` block. A call that gets no answer within 10 seconds counts as a failed attempt for that file, and the pass goes on. Vectorize then takes a few minutes to make new vectors searchable (Vectorize reported all vectors about 3 minutes after the last pass in the live check).
- Every write afterwards re-indexes just the file it touched, in the background, without delaying the reply. Keyword search reads the committed file, so it finds the new line at once; search by meaning finds it once Vectorize has applied the change (about 2 minutes in the live check).
- Until the index is complete, search still works. Hybrid results simply improve as more files are indexed, and the keyword side always covers everything.

To check on it:

1. **Ask a client to search**, then look at the structured result. `mode` should be `hybrid`, and results should carry a `dense` entry under `channels`. If `mode` is `lexical`, the Worker has no `AI`, `VECTORIZE` or `INDEX_KV` binding: re-check step 3 and that you deployed with `-c wrangler.local.toml`.
2. **Count the vectors:** `npx wrangler vectorize info mcp-commonplace-memory` shows how many are stored. Expect roughly one per fact line plus one per file.
3. **Check completion:** the KV key `retrieval:head` holds the repo head that was last fully indexed. When it equals your memory repo's latest commit, nothing is left to do:

   ```sh
   npx wrangler kv key get "retrieval:head" --binding INDEX_KV --remote --text -c wrangler.local.toml
   ```

4. **Watch for errors:** `npx wrangler tail -c wrangler.local.toml` and search for `index reconcile`, which says after each pass how many files it did and whether there is more to do, and for `index update failed`. Index failures are logged and never fail a search or a write.

These checks follow the code (`src/worker/retrieval.ts`, `src/store/index/workers-ai.ts`) and the wrangler CLI help. The code behind them was run against real Workers AI, Vectorize and KV on a test Worker (see the README's live check), but the wrangler commands above were not run there; if a command or flag differs on your wrangler version, `npx wrangler <command> --help` is the reference. `retrieval:head` holds the commit id of the memory repo's head, the same value `git rev-parse HEAD` prints in an up-to-date clone.

### 6. Optional: local stdio mode

If you use the stdio mode for Claude Code (`node src/cli/main.ts stdio --repo owner/name`), it builds its own search index on your machine, so nothing needs deploying. The first run downloads the embedding model (about 34 MB, the quantised `Xenova/bge-small-en-v1.5` weights) into `~/.cache/mcp-commonplace` (or `$MCP_COMMONPLACE_CACHE`), at a pinned revision, which needs internet access to Hugging Face once. The folder is readable only by you. If the model cannot load, stdio mode logs one line and carries on with lexical search.

To fill the on-disk embedding cache from a local clone of your memory repo, so the first search is not slow:

```sh
node src/cli/main.ts reindex --dir ../memory
```

(or `npm run reindex -- --dir ../memory`). It embeds every searchable line, reuses what is cached and prunes what no longer exists. `reindex --check` changes nothing and exits with code 1 if anything is missing from the cache, which is useful in CI.

### 7. Optional: run the consolidation pass on a clone

Consolidation is a tidy-up for your memory repo. It finds near-duplicate lines, lines that share a key but disagree, possible updates and lines past their review date, and writes a plain-English report. Without `--dense` it uses no model, and it never touches your default branch.

Run it on a **clone of your private memory repo**, not on the mcp-commonplace code:

```sh
git clone git@github.com:<owner>/<memory-repo>.git ../memory
node src/cli/main.ts consolidate --dir ../memory
```

That is a dry run: it prints the report and changes nothing. Useful options:

- `--report <file>` saves the report.
- `--dense` also compares meaning-based similarity (loads the local model).
- `--apply` puts the proposed edits on a new branch in the clone (the base branch is never committed to; the clone must have no uncommitted changes).
- `--open-pr` pushes that branch and opens a pull request with the `gh` command line tool. Read the diff before merging.

If you never merge the pull request, nothing changes.

## Rollback

v2 does not rewrite your data, so there is nothing to migrate back. Redeploy the v1 code:

```sh
git checkout 101ae9b   # the last v1 commit on main (package version 0.1.0; there is no tag)
npm ci
npx wrangler deploy -c wrangler.local.toml
git checkout main      # back to the latest code once you are ready to try again
```

If you have deployed the memory object, Cloudflare does not accept code without its class. Before that deploy, add the two lines from step 2 of [the recipe](deploy.md#the-deploy-that-creates-the-memory-object) to `src/worker/index.ts`, and keep the two blocks in `wrangler.local.toml`.


Notes:

- **Memory files** written by v2 carry extra fields in their comments. v1 ignores them and reads the line normally (checked by running v1's parser over a v2 line). The one visible difference is that v1 search treats a superseded line as an ordinary fact, so it can return an outdated value next to its replacement. Close old lines by hand (or delete them) if that matters to you.
- **The three bindings** in `wrangler.local.toml` are harmless to v1, which ignores them. You can leave them or remove them.
- **The Vectorize index and the `idx:` keys** cost nothing to leave behind. To remove them: `npx wrangler vectorize delete mcp-commonplace-memory`, and delete the `INDEX_KV` namespace (`npx wrangler kv namespace delete --binding INDEX_KV -c wrangler.local.toml`). It is separate from the OAuth keys, so clients stay signed in either way.
- **Clients** need no change in either direction.

## Upgrade my live server: checklist

Paste this into the pull request description.

- [ ] Note the current deployed commit (`git rev-parse HEAD` in the server clone) so you can roll back.
- [ ] `git pull` (or check out the v2 release), then `npm ci` and `npm run check`; all three finish without errors.
- [ ] Optional hybrid search: `npx wrangler vectorize create mcp-commonplace-memory --dimensions=384 --metric=cosine` and `npx wrangler kv namespace create INDEX_KV`, then add the `[ai]`, `[[vectorize]]` and `INDEX_KV` blocks to `wrangler.local.toml`.
- [ ] With v3 code: the `[[durable_objects.bindings]]`, `[[migrations]]` and `[triggers]` blocks are in `wrangler.local.toml` (`scripts/setup.sh` adds them and deploys).
- [ ] `npx wrangler deploy -c wrangler.local.toml`, then `curl -i https://<worker>/mcp` returns `401` with a `WWW-Authenticate` header.
- [ ] From a connected client, run `memory_search` on a known fact: it returns the right line, and with hybrid search on, `mode` is `hybrid`.
- [ ] Wait about 10 minutes of normal use, then `npx wrangler vectorize info mcp-commonplace-memory` shows vectors stored, and `npx wrangler tail -c wrangler.local.toml` shows no `index reconcile failed`.
- [ ] Try one change: ask a client to record a changed fact with `memory_supersede` on a scratch file, and confirm the memory repo shows one commit with the old line closed and the new line after it.
- [ ] If anything is wrong, roll back: check out the noted commit, `npm ci`, redeploy (with the extra lines under Rollback if you deployed the memory object). No data migration is needed.
