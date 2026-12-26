// Saved documents and stored files, end to end with no account and no key: the in-memory store,
// the in-memory blob store and the real /files/ HTTP handler stand in for GitHub, R2 and curl.
// Run: node scripts/demo-docs.ts. Synthetic text only; the README's "Documents and files" output is from this.
import { sha256Hex } from "../src/core/documents.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { InMemoryBlobStore } from "../src/store/blobs-memory.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { handleFileRequest } from "../src/worker/files.ts";

const NOW = new Date("2026-12-13T10:00:00Z");
const ORIGIN = "https://mcp-commonplace.example.workers.dev";
const blobs = new InMemoryBlobStore();
// A throwaway signing key for this run; a real server reads FILE_URL_SECRET.
const urlSecret = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
const ctx: ToolContext = {
  store: new InMemoryStore(),
  actor: { client: "claude-work", user: "alex" },
  now: () => NOW,
  files: { blobs, urlSecret, baseUrl: ORIGIN, principal: "1001" },
};

async function run(name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = await TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  // Versions, signed tokens and the data notice are left out for width.
  const shown = out.text
    .split("\n")
    .filter((l) => !l.startsWith("[memory]"))
    .map((l) => l.replace(/ \(version [0-9a-f]{40}\)/g, "").replace(/\/files\/(upload|download)\/[A-Za-z0-9_.-]+/g, "/files/$1/<token>"))
    .map((l) => (/^[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]+$/.test(l) ? "<upload_id>" : l));
  console.log(`> ${name} ${JSON.stringify(input, (k, v) => (k === "text" && typeof v === "string" && v.length > 60 ? `<${v.length} characters>` : k === "upload_id" ? "<upload_id>" : v))}`);
  console.log(`${shown.join("\n")}\n`);
  return out.data ?? {};
}

await run("memory_save_document", {
  title: "Stackfix round 2 prep",
  description: "Prep notes for the Stackfix round 2 interview",
  source_url: "https://docs.google.com/document/d/abc123/edit",
  source_type: "gdoc",
  text: "# Stackfix round 2\n\nAsk about the procurement workflow.\nBring the pricing teardown.\n",
});
const call = Array.from({ length: 6000 }, (_, i) => `Speaker ${i % 2 ? "B" : "A"}: turn ${i} about onboarding and churn in the pilot.`);
call[4200] = "Speaker A: the procurement team signs off anything over 10k.";
await run("memory_save_document", { title: "Pilot call", description: "Pilot call transcript", source_url: "urn:call:pilot-2026-12-12", source_type: "transcript", text: call.join("\n") });
await run("memory_search", { query: "procurement sign off" });

const pdf = new TextEncoder().encode("%PDF-1.7 synthetic board deck");
const req = await run("memory_request_upload", { filename: "Board deck.pdf", mime_type: "application/pdf", size: pdf.length, sha256: await sha256Hex(pdf) });
// What the agent's curl does.
const put = await handleFileRequest(
  new Request(String(req.upload_url), { method: "PUT", body: pdf, headers: { "Content-Type": "application/pdf" } }),
  { blobs, urlSecret, allowedGithubIds: new Set(["1001"]), now: () => NOW.getTime() },
);
console.log(`$ curl -X PUT ... (HTTP ${put.status})\n`);
await run("memory_complete_upload", { upload_id: req.upload_id, description: "Board deck for the December meeting", extracted_text: "Board deck. Revenue grew in the pilot." });
await run("memory_list", {});
