/* global Response, URL */
// A short-lived test Worker that exposes three real Cloudflare bindings (Workers AI, Vectorize and a KV namespace)
// over HTTP, so scripts/live-check/run.ts can drive the repo's own production adapters, reconcile and search code
// from Node against the real services. It holds no memory data and has no OAuth: every request needs the
// x-check-token header, set as a secret at deploy time. Deploy it under its own name with its own index and
// namespace, never in place of an mcp-commonplace Worker, and delete all three when the check is done.
export default {
  async fetch(request, env) {
    if (request.method !== "POST" || request.headers.get("x-check-token") !== env.CHECK_TOKEN) {
      return new Response("not found", { status: 404 });
    }
    const op = new URL(request.url).pathname.slice(1);
    const a = await request.json();
    const toF32 = (v) => (v ? { ...v, values: new Float32Array(v.values) } : v);
    let out;
    try {
      if (op === "ai") out = await env.AI.run(a.model, a.inputs);
      else if (op === "vz/query") out = await env.VECTORIZE.query(new Float32Array(a.vector), a.options);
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
