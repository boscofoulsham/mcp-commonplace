/* global Response, URL */
// A short-lived test Worker that exposes three real Cloudflare bindings (Workers AI, Vectorize and a KV namespace)
// over HTTP, so scripts/live-check/run.ts can drive the repo's own production adapters, reconcile and search code
// from Node against the real services. It holds no memory data and has no OAuth: every request needs the
// x-check-token header, set as a secret at deploy time, and it only runs the two models the repo uses. Deploy it
// under its own name with its own index and namespace, never in place of an mcp-commonplace Worker, and delete all
// three when the check is done. With wrangler (any names work; these are the ones used on 9 December 2026):
//   npx wrangler vectorize create mcp-commonplace-live-check --dimensions=384 --metric=cosine --no-update-config
//   npx wrangler kv namespace create mcp-commonplace-live-check-INDEX_KV --no-update-config   (note the id it prints)
//   save scripts/live-check/wrangler.toml (git-ignored) with name = "mcp-commonplace-live-check",
//     main = "proxy-worker.js", compatibility_date = "2026-12-01", [ai] binding = "AI",
//     [[vectorize]] binding = "VECTORIZE", index_name = "mcp-commonplace-live-check" and
//     [[kv_namespaces]] binding = "INDEX_KV", id = <the id above>
//   Pass -c scripts/live-check/wrangler.toml to every Worker command below: without it wrangler uses the repo's own
//   wrangler.toml, whose name is mcp-commonplace, and would deploy over or delete your real Worker.
//   npx wrangler deploy -c scripts/live-check/wrangler.toml
//   npx wrangler secret put CHECK_TOKEN -c scripts/live-check/wrangler.toml   (a random value of 32 or more characters)
//   LIVE_CHECK_URL=https://<its workers.dev host> LIVE_CHECK_TOKEN=<that value> node scripts/live-check/run.ts
// Afterwards: npx wrangler delete -c scripts/live-check/wrangler.toml,
//   npx wrangler vectorize delete mcp-commonplace-live-check and
//   npx wrangler kv namespace delete --namespace-id <the id>.
const MODELS = new Set(["@cf/baai/bge-small-en-v1.5", "@cf/baai/bge-reranker-base"]);

/** Constant-time comparison, so response timing does not reveal how much of a guessed token was right. */
function sameToken(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    if (!env.CHECK_TOKEN || env.CHECK_TOKEN.length < 32) return new Response("not configured", { status: 500 });
    if (request.method !== "POST" || !sameToken(request.headers.get("x-check-token"), env.CHECK_TOKEN)) {
      return new Response("not found", { status: 404 });
    }
    const op = new URL(request.url).pathname.slice(1);
    const toF32 = (v) => (v ? { ...v, values: new Float32Array(v.values) } : v);
    let out;
    try {
      const a = await request.json();
      if (op === "ai") {
        if (!MODELS.has(a.model)) return new Response("model not allowed", { status: 403 });
        out = await env.AI.run(a.model, a.inputs);
      } else if (op === "vz/query") out = await env.VECTORIZE.query(new Float32Array(a.vector), a.options);
      else if (op === "vz/upsert") out = await env.VECTORIZE.upsert(a.vectors.map(toF32));
      else if (op === "vz/delete") out = await env.VECTORIZE.deleteByIds(a.ids);
      else if (op === "vz/get") out = (await env.VECTORIZE.getByIds(a.ids)).map((v) => v.id);
      else if (op === "vz/describe") out = await env.VECTORIZE.describe();
      else if (op === "kv/get") out = await env.INDEX_KV.get(a.key);
      else if (op === "kv/put") out = await env.INDEX_KV.put(a.key, a.value, a.options);
      else if (op === "kv/delete") out = await env.INDEX_KV.delete(a.key);
      else if (op === "kv/list") out = await env.INDEX_KV.list(a.options);
      else return new Response("not found", { status: 404 });
    } catch (e) {
      return Response.json({ error: String(e && e.message ? e.message : e) }, { status: 500 });
    }
    return Response.json({ result: out ?? null });
  },
};
