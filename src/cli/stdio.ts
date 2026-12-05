// Local stdio mode: the same tools as the remote server, backed by the same GitHub repo.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer } from "../mcp/register.ts";
import { GitHubStore } from "../store/github.ts";
import type { ToolContext } from "../core/types.ts";

export interface StdioOptions {
  token: string;
  /** "owner/name" */
  repo: string;
  branch?: string;
  client?: string;
  version?: string;
}

export async function runStdio(opts: StdioOptions): Promise<void> {
  const [owner, repo, ...rest] = opts.repo.split("/");
  if (!owner || !repo || rest.length > 0) throw new Error(`--repo must look like owner/name, got "${opts.repo}"`);
  const store = new GitHubStore({ owner, repo, branch: opts.branch, token: opts.token });
  const ctx: ToolContext = {
    store,
    actor: { client: opts.client ?? "claude-code-local", user: "local" },
    now: () => new Date(),
  };
  const server = buildServer(() => ctx, { version: opts.version ?? "0.0.0" });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout belongs to the protocol; log to stderr only.
  process.stderr.write(`mcp-commonplace: stdio server ready for ${owner}/${repo}\n`);
}
