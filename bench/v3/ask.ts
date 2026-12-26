// One read-only tool call on the held-out world, for an agent that works on a task the way a connected app would.
//
//   node bench/v3/ask.ts <tree> about                          the server's instructions and its read tools
//   node bench/v3/ask.ts <tree> <tool> --log <file> --input '<json>'
//
// Every call is appended to the log with its size, so the tokens an agent really used can be added up.
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AS_OF, estimateTokens, loadTree, loadWorld } from "./harness.ts";

const READ_TOOLS = ["memory_brief", "memory_search", "memory_read", "memory_list"];

const { positionals, values } = parseArgs({ allowPositionals: true, options: { log: { type: "string" }, input: { type: "string", default: "{}" } } });
const [path, tool] = positionals;
if (!path || !tool) throw new Error("usage: node bench/v3/ask.ts <tree> about | <tool> --log <file> --input <json>");
const tree = await loadTree(path);
const names = READ_TOOLS.filter((n) => tree.tools.includes(n));
if (tool === "about") {
  const { SERVER_INSTRUCTIONS } = (await import(pathToFileURL(join(resolve(path), "src/mcp/register.ts")).href)) as { SERVER_INSTRUCTIONS: string };
  console.log(`# What the memory server tells every app\n\n${SERVER_INSTRUCTIONS}\n\n${tree.describe(names)}`);
} else {
  if (!names.includes(tool)) throw new Error(`only ${names.join(", ")} can be called here`);
  const session = await tree.open(loadWorld(), AS_OF, "hybrid");
  let text: string;
  try {
    text = (await session.call(tool, JSON.parse(values.input) as Record<string, unknown>)).text;
  } catch (e) {
    // The agent sees a tool error as text, as over MCP.
    const { message, hint } = e as Error & { hint?: string };
    text = hint ? `${message}\n${hint}` : message;
  }
  if (values.log) appendFileSync(values.log, `${JSON.stringify({ tool, input: values.input, tokens: estimateTokens(text) })}\n`);
  console.log(text);
}
