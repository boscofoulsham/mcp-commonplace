// The nightly tidy of the memory (src/core/session/tidy.ts), run by the Worker's scheduled handler. It has no user and no
// request, and never touches OAuth, Workers AI or Vectorize: the job after it (nightlyIndex in retrieval.ts) brings the
// vector index up to date with what it changed.
import { runTidy, type TidyOutcome } from "../core/session/tidy.ts";
import type { MemoryStore } from "../core/types.ts";

/** TIDY = "off" turns the tidy off; anything else, or nothing, leaves it on. */
export function tidyIsOff(value: string | undefined): boolean {
  return ["off", "false", "0", "no"].includes((value ?? "").trim().toLowerCase());
}

/** Runs the tidy and logs one line without any memory content. Errors are logged, not thrown: the next night tries again. */
export async function nightly(env: { TIDY?: string }, store: MemoryStore, now: Date): Promise<TidyOutcome> {
  if (tidyIsOff(env.TIDY)) return { status: "skipped", why: 'TIDY is "off"' };
  try {
    const out = await runTidy({ store, now });
    console.log(
      out.status === "skipped"
        ? `[mcp-commonplace] nightly tidy skipped: ${out.why}`
        : `[mcp-commonplace] nightly tidy ${out.save_id ?? "(no edits)"}: ${out.plan.folded.length} folded, ${out.plan.decisions.length} to decide`,
    );
    return out;
  } catch (err) {
    // Store errors are scrubbed of tokens and hold no memory text.
    console.error(`[mcp-commonplace] nightly tidy failed: ${err instanceof Error ? err.message.split("\n")[0]?.slice(0, 200) : "unknown"}`);
    return { status: "skipped", why: "it failed" };
  }
}
