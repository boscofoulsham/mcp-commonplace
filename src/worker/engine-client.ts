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
    return await stub.fetch(new Request(request, { headers }));
  } catch (err) {
    // The object restarted, is overloaded, or used up the day's free allowance. The work is not repeated here: a write
    // may already have happened, and heavy work in the Worker is what the object is there to avoid.
    console.error(`memory engine did not answer (${err instanceof Error ? err.name : typeof err})`);
    return Response.json(
      { error: "engine_unavailable", message: "The memory server could not finish this request. Try again in a few seconds; check first whether a write went through." },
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
