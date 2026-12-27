// The Worker's side of the memory object (src/worker/engine.ts): which requests go to it, and how it learns who asks.
//
// Why there is an object at all: Workers Free gives a request 10 ms of CPU, and reading a whole memory takes more. The
// Worker keeps what must face the internet (OAuth, consent, allowlist, CORS, signed URL checks) and one Durable Object
// per instance does the rest. See docs/architecture.md, "Where the work runs".
//
// - Identity: the object has no public address; only this Worker's binding reaches it. The verified caller travels in
//   one header that forward() always sets itself, over anything a client sent under that name.
// - Off or not bound: forward() answers null without touching the request, and the caller does the work in the Worker.
import type { Props } from "./auth.ts";

/** Holds the job and the verified caller. Set by forward() on every request to the object, never read by the Worker. */
export const CALLER_HEADER = "x-commonplace-caller";

/** On an answer that is an event stream: the ids of the requests it is to answer. Never leaves the Worker. */
const IDS_HEADER = "x-commonplace-ids";
/** Far more than any client needs; a request with longer ids is served, but gets no error if its answer breaks off. */
const MAX_IDS = 4_000;

const UNFINISHED = "The memory server could not finish this request. Try again in a few seconds; check first whether a write went through.";

/** One object per deployed instance: every user of it shares one memory repository. */
const OBJECT_NAME = "memory";

/** What the object is asked to do. The request itself (method, URL, headers, body) goes along unchanged. */
export type EngineJob = { kind: "mcp"; props: Props } | { kind: "runs"; props: Props } | { kind: "upload" };

type EngineEnv = Pick<Env, "MEMORY_ENGINE" | "USE_MEMORY_ENGINE">;

/** Whether requests go to the object: it is bound, and USE_MEMORY_ENGINE does not turn it off. */
export function engineIsOn(env: EngineEnv): boolean {
  return env.MEMORY_ENGINE !== undefined && !["off", "false", "no", "0"].includes((env.USE_MEMORY_ENGINE ?? "").trim().toLowerCase());
}

/** The object, for a call the Worker makes itself (cron triggers), or null when it is off or not bound. */
export function engine(env: EngineEnv) {
  return engineIsOn(env) && env.MEMORY_ENGINE ? env.MEMORY_ENGINE.get(env.MEMORY_ENGINE.idFromName(OBJECT_NAME)) : null;
}

/** Sends the request to the object and returns its answer, or null when the Worker should do the work itself. */
export async function forward(request: Request, env: EngineEnv, job: EngineJob): Promise<Response | null> {
  const stub = engine(env);
  if (!stub) return null;
  const headers = new Headers(request.headers);
  // The object needs neither: the Worker has checked the token.
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.set(CALLER_HEADER, encodeURIComponent(JSON.stringify(job)));
  try {
    return completed(await stub.fetch(new Request(request, { headers })));
  } catch (err) {
    // The object restarted, is overloaded, or used up the day's free allowance. The work is not repeated here: a write
    // may already have happened, and heavy work in the Worker is what the object is there to avoid.
    console.error(`memory engine did not answer (${err instanceof Error ? err.name : typeof err})`);
    return Response.json(
      { error: "engine_unavailable", message: UNFINISHED },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } },
    );
  }
}

/** Reads what forward() wrote. Null when it is missing or malformed. */
export function readJob(request: Request): EngineJob | null {
  try {
    return JSON.parse(decodeURIComponent(request.headers.get(CALLER_HEADER) ?? "")) as EngineJob;
  } catch {
    return null;
  }
}

/** The object's side: notes on a streamed answer which requests it is for. `copy` is a clone of the request. */
export async function withIds(copy: Request, res: Response): Promise<Response> {
  if (!isStream(res)) {
    void copy.body?.cancel().catch(() => undefined);
    return res;
  }
  const sent = await copy.json().catch(() => null);
  const ids = (Array.isArray(sent) ? sent : [sent]).flatMap((m: { id?: unknown; method?: unknown } | null) => (m?.method !== undefined && (typeof m.id === "string" || typeof m.id === "number") ? [m.id] : []));
  const value = encodeURIComponent(JSON.stringify(ids));
  if (ids.length === 0 || value.length > MAX_IDS) return res;
  const headers = new Headers(res.headers);
  headers.set(IDS_HEADER, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function isStream(res: Response): boolean {
  return res.body !== null && /^text\/event-stream\b/i.test(res.headers.get("Content-Type") ?? "");
}

/**
 * The Worker's side. A streamed answer starts with status 200 before the work is done, so an object that ends in between
 * can no longer become a 503. Then each request still open gets a JSON-RPC error and the stream ends properly.
 * Only whole events are passed on, so the error never lands inside half an event. Nothing is parsed unless it breaks.
 */
function completed(res: Response): Response {
  const noted = res.headers.get(IDS_HEADER);
  if (noted === null || !res.body) return res;
  const headers = new Headers(res.headers);
  headers.delete(IDS_HEADER);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const passed: Uint8Array[] = [];
  let partial: Uint8Array[] = [];
  let left = false;
  const end = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    console.error("memory engine ended in the middle of an answer");
    const answered = answeredIn(passed);
    const open = (JSON.parse(decodeURIComponent(noted)) as (string | number)[]).filter((id) => !answered.has(id));
    const events = open.map((id) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: UNFINISHED } })}\n\n`);
    if (events.length > 0) controller.enqueue(new TextEncoder().encode(events.join("")));
    controller.close();
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const next = await reader.read().catch(() => null);
        // The client hung up: nobody is waiting for the rest, and nothing went wrong.
        if (left) return;
        if (next === null) return end(controller);
        if (next.done) {
          // The server closes a stream only after the last answer, so a clean end needs a look only if nothing, or half
          // an event, came before it.
          if (passed.length === 0 || partial.length > 0) return end(controller);
          return controller.close();
        }
        if (next.value.length === 0) continue;
        const cut = endOfEvent(partial.at(-1), next.value);
        if (cut === 0) {
          partial.push(next.value);
          continue;
        }
        const whole = [...partial, next.value.subarray(0, cut)];
        partial = cut < next.value.length ? [next.value.subarray(cut)] : [];
        for (const chunk of whole) {
          passed.push(chunk);
          controller.enqueue(chunk);
        }
        return;
      }
    },
    cancel(reason) {
      left = true;
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

const NEWLINE = 10;

/** Where the last whole event in `chunk` ends (after its empty line), or 0. `before` is the chunk it continues. */
function endOfEvent(before: Uint8Array | undefined, chunk: Uint8Array): number {
  for (let i = chunk.lastIndexOf(NEWLINE); i > 0; i = chunk.lastIndexOf(NEWLINE, i - 1)) if (chunk[i - 1] === NEWLINE) return i + 1;
  return chunk[0] === NEWLINE && before?.at(-1) === NEWLINE ? 1 : 0;
}

/** Ids of the requests these events answer. */
function answeredIn(events: readonly Uint8Array[]): Set<unknown> {
  const decoder = new TextDecoder();
  const text = events.map((e) => decoder.decode(e, { stream: true })).join("");
  const ids = new Set<unknown>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      const message = JSON.parse(line.slice(5)) as { id?: unknown; method?: unknown };
      if (message.method === undefined) ids.add(message.id);
    } catch {
      // Not a message, for example an empty first event.
    }
  }
  return ids;
}
