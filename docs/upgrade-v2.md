# Upgrading a v1 server to v2

For the person who runs the server: you deployed mcp-commonplace v1 with Wrangler following [setup.md](setup.md), and you want v2. You are comfortable with a terminal, `git` and `npx wrangler`, and you do not need to read any code.

The short version: the upgrade is a pull and a deploy. Your memory files do not change, your clients keep working, and the new search needs two optional Cloudflare bindings that you can add now, later or never. Rolling back is a redeploy.

<!-- verify: written against the v2 branch at commit b588b32. Re-read this page against the final tree before release: wrangler.toml, the reindex and consolidate wiring in src/cli/main.ts, and docs/spec-support.md were still being written by other agents. -->

## What changes and what does not

**Does not change**

- **Your data.** Memory stays as plain Markdown in your private repo. Every v1 file parses and behaves as before, and nothing is rewritten by the upgrade. v2 only adds optional fields to the comment at the end of a fact line; see [memory-format.md](memory-format.md#v2-metadata).
- **Your auth and secrets.** The GitHub OAuth app, the storage token, the allowlist and the KV namespace are untouched. You do not re-sign-in any client.
- **Your setup.** Same `wrangler.local.toml`, same `npx wrangler deploy -c wrangler.local.toml`.
- **Tool names and inputs.** Every v1 tool keeps its name, its input fields and its output fields.

**Changes, all additive**

- **A new tool**, `memory_supersede`, which closes an old fact and records its replacement in one commit, so a changed fact no longer sits beside its outdated twin.
- **New optional inputs**: `as_of` and `include_history` on `memory_search` and `memory_read`, and `mode` (`lexical` or `hybrid`) on `memory_search`. Leave them out and you get today's facts.
- **New output fields**: line ids, keys, `until` and `superseded_by`, and per-result channel scores in `structuredContent`.
- **Better search without any new binding.** With no Cloudflare AI or Vectorize binding, `memory_search` is still lexical, now BM25 instead of v1's token overlap.
- **Hybrid search with the two optional bindings** (below): meaning-based matching fused with keyword matching.
- **Protocol.** Clients on the 2025-11-25 protocol keep working. v2 adds the newer 2026-07-28 details where the SDK supports them (stable tool order, `outputSchema` with `structuredContent`, cache hints); the table of what is and is not supported is in [spec-support.md](spec-support.md). <!-- verify: spec-support.md is written by another agent; confirm the file exists and that the 2025-11-25 claim matches its table. -->
- **Two extra commands** you can run on your own machine: `reindex` and `consolidate` (see below).

Cost: the Workers and KV free plans still cover the Worker. Hybrid search uses Workers AI and Vectorize, which have their own free allowances (10,000 neurons a day for Workers AI, and 5 million stored vector dimensions, about 13,000 lines of memory, for Vectorize, as checked on 9 December 2026; see [research-v2.md](research-v2.md#2-cloudflare)). Check Cloudflare's pages for current numbers before you rely on them.

## Step by step

All commands run from your clone of `mcp-commonplace`, with the `wrangler.local.toml` you made during setup.

### 1. Pull

```sh
git pull
```

Until v2 is merged to the default branch, fetch the branch instead: `git fetch origin v2 && git checkout v2`. <!-- verify: replace with the release tag or merged main instruction at release. -->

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
```

Then add both blocks to your **`wrangler.local.toml`**. The new template (`wrangler.toml`) carries them commented out, but your local copy was made before v2, so it will not have them. Copy the two blocks from the bottom of `wrangler.toml` and remove the leading `#` from each line:

```toml
[ai]
binding = "AI"

[[vectorize]]
binding = "VECTORIZE"
index_name = "mcp-commonplace-memory"
```

Both bindings are needed. With only one of them the Worker stays lexical. <!-- verify: the exact commands and blocks above were copied from wrangler.toml on 9 December 2026; the wrangler.toml owner was still editing it. Diff against the final wrangler.toml before release. -->

The index also records which files it has indexed in your existing `OAUTH_KV` namespace, under the key prefix `idx:` (plus one key, `retrieval:head`). You do not create another namespace. That is roughly one KV write per file changed, against the free plan's 1,000 writes a day.

### 4. Deploy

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

- The first `memory_search` after the deploy schedules a background pass. Each pass indexes a handful of files (at most 5 files or about 200 lines), and a new pass starts no more than once a minute. A repo of 40 files is therefore complete after about 8 minutes of normal searching; a bigger one takes proportionally longer.
- Every write afterwards re-indexes just the file it touched, in the background, without delaying the reply.
- Until the index is complete, search still works. Hybrid results simply improve as more files are indexed, and the keyword side always covers everything.

To check on it:

1. **Ask a client to search**, then look at the structured result. `mode` should be `hybrid`, and results should carry a `dense` entry under `channels`. If `mode` is `lexical`, the Worker has no `AI` or `VECTORIZE` binding: re-check step 3 and that you deployed with `-c wrangler.local.toml`.
2. **Count the vectors:** `npx wrangler vectorize info mcp-commonplace-memory` shows how many are stored. Expect roughly one per fact line plus one per file.
3. **Check completion:** the KV key `retrieval:head` holds the repo head that was last fully indexed. When it equals your memory repo's latest commit, nothing is left to do:

   ```sh
   npx wrangler kv key get "retrieval:head" --binding OAUTH_KV --remote --text -c wrangler.local.toml
   ```

4. **Watch for errors:** `npx wrangler tail -c wrangler.local.toml` and search for `index reconcile failed` or `index update failed`. Index failures are logged and never fail a search or a write.

<!-- verify: items 1 to 4 were written from reading src/worker/retrieval.ts, src/store/index/workers-ai.ts and the wrangler CLI help, not from a live deploy. Run once against a scratch Worker and adjust the wording (in particular whether `retrieval:head` holds a commit id that matches `git rev-parse HEAD` in the memory repo, and the exact KV command flags). -->

### 6. Optional: local stdio mode

If you use the stdio mode for Claude Code (`node src/cli/main.ts stdio --repo owner/name`), it builds its own search index on your machine, so nothing needs deploying. The first run downloads the embedding model (about 34 MB, the quantised `Xenova/bge-small-en-v1.5` weights) into `.cache/models`, which needs internet access to Hugging Face once. If the model cannot load, stdio mode logs one line and carries on with lexical search.

To fill the on-disk embedding cache from a local clone of your memory repo, so the first search is not slow:

```sh
node src/cli/main.ts reindex --dir ../memory
```

(or `npm run reindex -- --dir ../memory`). It embeds every searchable line, reuses what is cached and prunes what no longer exists. `reindex --check` changes nothing and exits with code 1 if anything is missing from the cache, which is useful in CI. <!-- verify: `reindex` and `consolidate` exist in src/cli/ and package.json scripts, but were not yet listed in the usage text or dispatch in src/cli/main.ts when this was written. Confirm `node src/cli/main.ts reindex --help` works. -->

### 7. Optional: run the consolidation pass on a clone

Consolidation is a tidy-up for your memory repo. It finds near-duplicate lines, lines that share a key but disagree, possible updates and lines past their review date, and writes a plain-English report. It uses no language model and it never touches your default branch.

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
git checkout 101ae9b   # the last v1 commit on main; replace with the v1 release tag if one exists
npm ci
npx wrangler deploy -c wrangler.local.toml
```

<!-- verify: 101ae9b is the merge commit at the head of main on 9 December 2026. There is no v1 tag yet; create one before merging v2 so this line can say `git checkout v1.0.0`. -->

Notes:

- **Memory files** written by v2 carry extra fields in their comments. v1 ignores them and reads the line normally (checked by running v1's parser over a v2 line). The one visible difference is that v1 search treats a superseded line as an ordinary fact, so it can return an outdated value next to its replacement. Close old lines by hand (or delete them) if that matters to you.
- **The two bindings** in `wrangler.local.toml` are harmless to v1, which ignores them. You can leave them or remove them.
- **The Vectorize index and the `idx:` keys** cost nothing to leave behind. To remove them: `npx wrangler vectorize delete mcp-commonplace-memory`, and delete the KV keys `retrieval:head` and any starting `idx:` (`npx wrangler kv key list --binding OAUTH_KV --prefix idx: --remote -c wrangler.local.toml`, then `kv key delete` for each). They are separate from the OAuth keys, so clients stay signed in either way.
- **Clients** need no change in either direction.

## Upgrade my live server: checklist

Paste this into the pull request description.

- [ ] Note the current deployed commit (`git rev-parse HEAD` in the server clone) so you can roll back.
- [ ] `git pull` (or check out the v2 release), then `npm ci` and `npm run check`; all three finish without errors.
- [ ] Optional hybrid search: `npx wrangler vectorize create mcp-commonplace-memory --dimensions=384 --metric=cosine`, then add the `[ai]` and `[[vectorize]]` blocks to `wrangler.local.toml`.
- [ ] `npx wrangler deploy -c wrangler.local.toml`, then `curl -i https://<worker>/mcp` returns `401` with a `WWW-Authenticate` header.
- [ ] From a connected client, run `memory_search` on a known fact: it returns the right line, and with hybrid search on, `mode` is `hybrid`.
- [ ] Wait about 10 minutes of normal use, then `npx wrangler vectorize info mcp-commonplace-memory` shows vectors stored, and `npx wrangler tail` shows no `index reconcile failed`.
- [ ] Try one change: ask a client to record a changed fact with `memory_supersede` on a scratch file, and confirm the memory repo shows one commit with the old line closed and the new line after it.
- [ ] If anything is wrong, roll back: check out the noted commit, `npm ci`, redeploy. No data migration is needed.
