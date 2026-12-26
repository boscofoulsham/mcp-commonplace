// The Worker scripts/files-check/run.ts starts in local workerd. Everything except /__check/ goes to the real entry
// point (src/worker/index.ts), so the /files/ routes run exactly as deployed. /__check/tool runs the repo's own tools
// with the file deps the real Worker would build from this environment, over an in-memory store in place of GitHub and
// with no sign-in. For local use only: never deploy it.
import { fileMetaPath } from "../../src/core/paths.ts";
import { TOOLS } from "../../src/core/tools.ts";
import { MemoryError, type ToolContext } from "../../src/core/types.ts";
import { InMemoryStore } from "../../src/store/memory.ts";
import { R2BlobStore, type R2Like } from "../../src/store/r2.ts";
import { fileDepsFromEnv } from "../../src/worker/files.ts";
import worker from "../../src/worker/index.ts";

const store = new InMemoryStore();

interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  principal?: string;
  /** Milliseconds to move the tools' clock forward. */
  advance?: number;
}

async function answer(work: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json({ ok: true, result: await work() });
  } catch (err) {
    if (err instanceof MemoryError) return Response.json({ ok: false, code: err.code, message: err.message, hint: err.hint });
    return Response.json({ ok: false, code: "CRASH", message: err instanceof Error ? `${err.name}: ${err.message}` : String(err) });
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/__check/tool") {
      const call = (await request.json()) as ToolCall;
      return answer(async () => {
        const { files, problem } = fileDepsFromEnv(env, env.MCP_RESOURCE, call.principal ?? "1001");
        const toolContext: ToolContext = {
          store,
          actor: { client: "files-check", user: "alex" },
          now: () => new Date(Date.now() + (call.advance ?? 0)),
          ...(files ? { files } : {}),
          ...(problem ? { filesProblem: problem } : {}),
        };
        const tool = TOOLS.find((t) => t.name === call.name);
        if (!tool) throw new Error(`no tool ${call.name}`);
        return tool.handler(toolContext, call.input);
      });
    }
    // R2's own refusal of a wrong SHA-256, which the upload route's earlier check normally hides.
    if (pathname === "/__check/r2-wrong-hash") {
      return answer(() => new R2BlobStore(env.FILES as unknown as R2Like).put("check/wrong-hash", new TextEncoder().encode("bytes"), { contentType: "text/plain", sha256: "0".repeat(64) }));
    }
    // Objects written past the tools: someone else's, and abandoned uploads.
    if (pathname === "/__check/seed") {
      const { count } = (await request.json()) as { count: number };
      return answer(async () => {
        await env.FILES!.put("backups/site.zip", "not ours");
        const dir = fileMetaPath("abandoned").slice(0, -".md".length);
        for (let i = 0; i < count; i += 50) {
          await Promise.all(Array.from({ length: Math.min(50, count - i) }, (_, n) => env.FILES!.put(`${dir}/${(i + n).toString(16).padStart(32, "0")}`, "x")));
        }
        return count;
      });
    }
    if (pathname === "/__check/keys") {
      return answer(async () => {
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
          const page: R2Objects = await env.FILES!.list(cursor ? { cursor } : {});
          keys.push(...page.objects.map((o) => o.key));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        return keys;
      });
    }
    return worker.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
