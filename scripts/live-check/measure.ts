// Drives measure-worker.ts so Cloudflare's own analytics can report CPU time and subrequests per request inside
// workerd. Each phase runs alone inside one clock minute, so the per-minute analytics separate them. Usage:
//   MEASURE_URL=https://<test-worker-host> MEASURE_TOKEN=<token> node scripts/live-check/measure.ts
// Prints the phase schedule as JSON (start and end of each phase, requests sent, and the code's own subrequest
// counts for the reconcile phase). Then read CPU time (in microseconds) and subrequests for each phase's minute
// from Cloudflare's GraphQL analytics API (POST https://api.cloudflare.com/client/v4/graphql):
//   query($a: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: {accountTag: $a}) {
//     workersInvocationsAdaptive(limit: 100, orderBy: [datetimeMinute_ASC],
//       filter: {scriptName: "mcp-commonplace-measure", datetime_geq: $from, datetime_leq: $to}) {
//       dimensions { datetimeMinute status } sum { requests subrequests errors }
//       quantiles { cpuTimeP25 cpuTimeP50 cpuTimeP75 cpuTimeP90 } max { cpuTime } min { cpuTime } } } } }
// The results of the run on 10 December 2026 are in bench/results/workers-cpu.json.
const URL_BASE = process.env.MEASURE_URL;
const TOKEN = process.env.MEASURE_TOKEN;
if (!URL_BASE || !TOKEN) {
  process.stderr.write("Set MEASURE_URL and MEASURE_TOKEN (see the comment at the top of this file).\n");
  process.exit(2);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => process.stderr.write(`${s}\n`);
const QUERIES = ["when is the app v2 launch?", "Sleep Coach monthly price", "who handles partnerships", "what did we decide about onboarding"];

async function hit(path: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${URL_BASE}${path}`, { headers: { "x-check-token": TOKEN as string } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Waits until 2 seconds into the next clock minute, so a phase never straddles two minutes. */
async function nextMinute(): Promise<void> {
  const now = Date.now();
  await sleep(60_000 - (now % 60_000) + 2_000);
}

interface Phase {
  name: string;
  route: string;
  start?: string;
  end?: string;
  sent: number;
  failed: number;
  note?: string;
}

const phases: Phase[] = [];
async function run(name: string, route: (i: number) => string, max = 40, budgetMs = 50_000): Promise<Phase> {
  await nextMinute();
  const p: Phase = { name, route: route(0), sent: 0, failed: 0, start: new Date().toISOString() };
  const began = Date.now();
  for (let i = 0; i < max && Date.now() - began < budgetMs; i++) {
    const r = await hit(route(i));
    p.sent++;
    if (r.status !== 200) p.failed++;
    await sleep(400);
  }
  p.end = new Date().toISOString();
  log(`${name}: ${p.sent} requests, ${p.failed} failed`);
  phases.push(p);
  return p;
}

const q = (i: number) => encodeURIComponent(QUERIES[i % QUERIES.length] ?? "");

await run("seed only (baseline)", () => "/seed");
await run("lexical search, cached index", (i) => `/search?fresh=0&q=${q(i)}`);
await run("lexical search after a write", (i) => `/search?fresh=1&q=${q(i)}`);
await run("memory_write of a 61 KB file", () => "/write-large");

// The index fills itself: one awaited reconcile pass per request, inside workerd, until complete.
await nextMinute();
const fill: Phase = { name: "reconcile passes from empty", route: "/reconcile", sent: 0, failed: 0, start: new Date().toISOString() };
const passes: Array<{ paths: number; subrequests: number; complete: boolean }> = [];
for (let i = 0; i < 30; i++) {
  const r = await hit("/reconcile");
  fill.sent++;
  if (r.status !== 200) {
    fill.failed++;
    log(`reconcile failed: ${JSON.stringify(r.body)}`);
    break;
  }
  const b = r.body as { paths: number; subrequests: number; complete: boolean };
  passes.push(b);
  if (b.complete) break;
  await sleep(1500);
}
fill.end = new Date().toISOString();
fill.note = JSON.stringify(passes);
phases.push(fill);
log(`reconcile: ${passes.length} passes, max ${Math.max(...passes.map((p) => p.subrequests))} subrequests (code's meter)`);

log("waiting 4 minutes for Vectorize to apply the vectors");
await sleep(240_000);
await run("hybrid search (production deps, self-heal in waitUntil)", (i) => `/hybrid?q=${q(i)}`);
await run("memory_append with onWrite (embed and upsert)", () => "/append", 25);

process.stdout.write(`${JSON.stringify({ phases }, null, 2)}\n`);
export {};
