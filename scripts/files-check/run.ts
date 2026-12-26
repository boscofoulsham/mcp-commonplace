// Runs documents and files inside real workerd with Cloudflare's local R2 simulation: no Cloudflare account and
// nothing left behind. Usage:
//   node scripts/files-check/run.ts
// It starts `wrangler dev` three times on a temporary config: with file storage set up, without the FILES bucket, and
// without FILE_URL_SECRET. Requests to /files/ go through the real Worker entry point; the curl commands the tools
// print are run as printed when curl is installed. Prints one line per check and exits 1 if any fails.
// Not covered: Cloudflare's hosted R2, and GitHub (the tools use an in-memory store here).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signToken, type Claims } from "../../src/core/files.ts";

const REPO = resolve(import.meta.dirname, "../..");
const SECRET = randomBytes(36).toString("base64");
const HOUR = 3600 * 1000;
let failed = 0;
let passed = 0;

function check(name: string, ok: boolean, detail: unknown = ""): void {
  if (ok) passed++;
  else failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)?.slice(0, 400)}`}\n`);
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

interface Running {
  base: string;
  stop: () => Promise<void>;
}

async function start(name: string, opts: { bucket: boolean; secret: boolean }): Promise<Running> {
  const dir = await mkdtemp(join(tmpdir(), "files-check-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = {
    name: "files-check",
    main: join(REPO, "scripts/files-check/worker.ts"),
    compatibility_date: "2026-12-01",
    compatibility_flags: ["nodejs_compat"],
    vars: {
      MCP_RESOURCE: `${base}/mcp`,
      ALLOWED_GITHUB_IDS: "1001,1002",
      MEMORY_REPO: "snoozly/memory",
      // Made up at run time; nothing here is a real credential or leaves this machine.
      GITHUB_CLIENT_ID: "files-check",
      GITHUB_CLIENT_SECRET: randomBytes(16).toString("hex"),
      MEMORY_GITHUB_TOKEN: randomBytes(16).toString("hex"),
      ...(opts.secret ? { FILE_URL_SECRET: SECRET } : {}),
    },
    kv_namespaces: [{ binding: "OAUTH_KV", id: "local" }],
    ...(opts.bucket ? { r2_buckets: [{ binding: "FILES", bucket_name: "local" }] } : {}),
  };
  await writeFile(join(dir, "wrangler.json"), JSON.stringify(config));
  const args = [join(REPO, "node_modules/wrangler/bin/wrangler.js"), "dev", "-c", join(dir, "wrangler.json"), "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", join(dir, "state")];
  const child: ChildProcess = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  const keep = (d: Buffer): void => void (log = (log + d.toString()).slice(-4000));
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.pid) {
      const gone = new Promise((r) => child.once("exit", r));
      try {
        process.kill(-child.pid, "SIGTERM"); // wrangler and the workerd it started, nothing else
      } catch {
        // Already gone.
      }
      await gone;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) break;
    const up = await fetch(`${base}/__check/tool`, { method: "POST", body: JSON.stringify({ name: "memory_list", input: {} }) }).catch(() => null);
    if (up?.ok) {
      process.stdout.write(`\n${name} (workerd on ${base})\n`);
      return { base, stop };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${log}`);
}

interface ToolAnswer {
  ok: boolean;
  code?: string;
  message?: string;
  result?: { text: string; data: Record<string, unknown> };
}

async function post(base: string, path: string, body: unknown = {}): Promise<ToolAnswer> {
  return (await (await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) })).json()) as ToolAnswer;
}

const tool = (base: string, name: string, input: Record<string, unknown>, extra: { principal?: string; advance?: number } = {}): Promise<ToolAnswer> =>
  post(base, "/__check/tool", { name, input, ...extra });

async function put(url: string, bytes: Uint8Array | ReadableStream, type: string): Promise<{ status: number; error?: string }> {
  const init = { method: "PUT", body: bytes, headers: { "Content-Type": type }, duplex: "half" } as RequestInit;
  const res = await fetch(url, init);
  return { status: res.status, ...((await res.json().catch(() => ({}))) as object) };
}

/** A request for these bytes, as an agent would make it. */
async function request(base: string, bytes: Uint8Array, filename: string, mime: string): Promise<{ id: string; url: string; curl: string; path: string }> {
  const out = await tool(base, "memory_request_upload", { filename, mime_type: mime, size: bytes.length, sha256: sha256(bytes) });
  if (!out.result) throw new Error(`memory_request_upload: ${out.code} ${out.message}`);
  const d = out.result.data as { upload_id: string; upload_url: string; curl: string; path: string };
  return { id: d.upload_id, url: d.upload_url, curl: d.curl, path: d.path };
}

function hasCurl(): boolean {
  try {
    execFileSync("curl", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function storageOn(): Promise<void> {
  const w = await start("File storage on", { bucket: true, secret: true });
  const scratch = await mkdtemp(join(tmpdir(), "files-check-bytes-"));
  try {
    const PDF = "application/pdf";
    const pdf = new TextEncoder().encode("%PDF-1.7 Snoozly board deck");

    // Upload, complete, download.
    const up = await request(w.base, pdf, "Board deck.pdf", PDF);
    const early = await tool(w.base, "memory_complete_upload", { upload_id: up.id, description: "Board deck" });
    check("completing before the PUT answers NOT_FOUND", early.code === "NOT_FOUND", early);
    if (hasCurl()) {
      await writeFile(join(scratch, "deck.pdf"), pdf);
      const out = execFileSync("sh", ["-c", up.curl.replace(/@'<path to [^']*>'/, `@'${join(scratch, "deck.pdf")}'`)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      check("the printed curl command uploads", (JSON.parse(out) as { ok?: boolean }).ok === true, out);
    } else check("PUT to the upload URL answers 201", (await put(up.url, pdf, PDF)).status === 201);
    check("replaying the upload URL answers 409", (await put(up.url, pdf, PDF)).status === 409);
    const stolen = await tool(w.base, "memory_complete_upload", { upload_id: up.id, description: "Board deck" }, { principal: "1002" });
    check("another allowed user cannot complete the upload", stolen.code === "FORBIDDEN", stolen);
    const done = await tool(w.base, "memory_complete_upload", { upload_id: up.id, description: "Board deck", extracted_text: "Revenue grew in the pilot." });
    check("completing checks R2's size and SHA-256 and stores the metadata", done.result?.data.path === "files/board-deck.md" && done.result.data.sha256 === sha256(pdf), done);
    const got = await tool(w.base, "memory_get_file", { slug: "board-deck" });
    const url = String(got.result?.data.download_url);
    const down = await fetch(url);
    const body = new Uint8Array(await down.arrayBuffer());
    check("the download returns the same bytes", down.status === 200 && sha256(body) === sha256(pdf), down.status);
    const h = down.headers;
    check(
      "the download is an attachment a browser will not run",
      h.get("content-disposition") === 'attachment; filename="Board deck.pdf"' && h.get("x-content-type-options") === "nosniff" && /sandbox/.test(h.get("content-security-policy") ?? "") && h.get("content-type") === PDF && /no-store/.test(h.get("cache-control") ?? ""),
      [...h],
    );
    const head = await fetch(url, { method: "HEAD" });
    check("HEAD answers with no body", head.status === 200 && (await head.arrayBuffer()).byteLength === 0, head.status);
    if (hasCurl()) {
      execFileSync("sh", ["-c", String(got.result?.data.curl)], { cwd: scratch, stdio: "ignore" });
      check("the printed curl command downloads", sha256(await readFile(join(scratch, "Board deck.pdf"))) === sha256(pdf));
    }

    // URLs that must not work.
    const now = Math.floor(Date.now() / 1000);
    const key = JSON.parse(Buffer.from(url.split("/").pop()!.split(".")[0]!, "base64url").toString()) as Claims;
    const status = async (secret: string, claims: Claims, op = "download"): Promise<number> => {
      const res = await fetch(`${w.base}/files/${op}/${await signToken(secret, claims)}`);
      await res.arrayBuffer();
      return res.status;
    };
    check("a correctly signed URL made by this script works", (await status(SECRET, { ...key, exp: now + 60 })) === 200);
    check("a URL signed with another key answers 403", (await status(randomBytes(36).toString("base64"), { ...key, exp: now + 60 })) === 403);
    check("an expired URL answers 403", (await status(SECRET, { ...key, exp: now - 1 })) === 403);
    check("a URL for someone not in ALLOWED_GITHUB_IDS answers 403", (await status(SECRET, { ...key, exp: now + 60, gid: "9999" })) === 403);
    const [claims, sig] = url.split("/").pop()!.split(".") as [string, string];
    const edited = Buffer.from(JSON.stringify({ ...key, key: "files/other/".padEnd(44, "0") })).toString("base64url");
    check("edited claims with the old signature answer 403", (await fetch(`${w.base}/files/download/${edited}.${sig}`)).status === 403);
    check("a download URL cannot upload", (await put(`${w.base}/files/upload/${claims}.${sig}`, pdf, PDF)).status === 403);
    check("a malformed URL answers 404", (await fetch(`${w.base}/files/download/x`)).status === 404);
    check("the bucket cannot be listed", (await fetch(`${w.base}/files/`)).status === 404);
    check("/mcp still asks for a sign-in", (await fetch(`${w.base}/mcp`, { method: "POST", body: "{}" })).status === 401);

    // Uploads that must not be stored.
    const strict = await request(w.base, pdf, "strict.pdf", PDF);
    check("the wrong Content-Type answers 415", (await put(strict.url, pdf, "text/html")).status === 415);
    check("one byte short answers 413", (await put(strict.url, pdf.slice(1), PDF)).status === 413);
    const chunks = (n: number): ReadableStream<Uint8Array> => new ReadableStream({ start(c) { for (let i = 0; i < n; i++) c.enqueue(pdf); c.close(); } });
    check("too many bytes with no Content-Length answers 413", (await put(strict.url, chunks(3), PDF)).status === 413);
    const other = pdf.map((b, i) => (i === 10 ? b + 1 : b));
    check("the right size with other bytes answers 422", (await put(strict.url, other, PDF)).status === 422);
    check("the right bytes are still accepted afterwards, chunked", (await put(strict.url, chunks(1), PDF)).status === 201);
    const wrong = await post(w.base, "/__check/r2-wrong-hash");
    check("R2 itself refuses a wrong SHA-256, and the store recognises the refusal", wrong.code === "INVALID_FORMAT", wrong);

    // The largest file.
    const big = new Uint8Array(25 * 1024 * 1024).map((_, i) => (i * 31) % 251);
    const bigUp = await request(w.base, big, "scan.png", "image/png");
    check("a 25 MB file uploads", (await put(bigUp.url, big, "image/png")).status === 201);
    const bigDone = await tool(w.base, "memory_complete_upload", { upload_id: bigUp.id, description: "A large scan" });
    check("and completes, flagged as not privacy-scanned", bigDone.result?.data.privacy_scan === "none", bigDone);
    const bigGot = await tool(w.base, "memory_get_file", { slug: "scan" });
    check("and downloads intact", sha256(new Uint8Array(await (await fetch(String(bigGot.result?.data.download_url))).arrayBuffer())) === sha256(big));

    // Delete.
    const gone = await tool(w.base, "memory_delete_file", { slug: "board-deck", version: got.result?.data.version });
    check("deleting removes the metadata and the bytes", gone.result?.data.bytes_deleted === true, gone);
    check("the download URL stops working", (await fetch(url)).status === 404);
    check("the old upload URL cannot bring the file back", (await put(up.url, pdf, PDF)).status === 410);
    const again = await tool(w.base, "memory_complete_upload", { upload_id: up.id, description: "Board deck" });
    check("nor can its upload_id", again.code === "FORBIDDEN", again);

    // Clean-up, over R2's own list cursor and 1,000-key batches.
    await post(w.base, "/__check/seed", { count: 1100 });
    const recent = await tool(w.base, "memory_clean_up_files", { dry_run: false });
    check("clean-up leaves recent uploads alone", (recent.result?.data.orphans as string[] | undefined)?.length === 0, recent);
    const cleaned = await tool(w.base, "memory_clean_up_files", { dry_run: false }, { advance: 3 * HOUR });
    // 1,100 seeded, and strict.pdf, which was uploaded but never completed.
    check("clean-up removes old unreferenced bytes and markers", (cleaned.result?.data.orphans as string[] | undefined)?.length === 1101 && cleaned.result?.data.markers === 1, cleaned.result?.text);
    const keys = ((await post(w.base, "/__check/keys")) as unknown as { result: string[] }).result;
    check("and keeps the stored file and objects it did not make", keys.length === 2 && keys.includes("backups/site.zip") && keys.some((k) => k.startsWith("files/scan/")), keys);

    await documents(w.base);
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await w.stop();
  }
}

/** Documents through tool calls alone, as a chat app with no shell would use them. */
async function documents(base: string): Promise<void> {
  const meta = { title: "Pilot call", description: "Pilot call transcript", source_url: "urn:call:snoozly-pilot", source_type: "transcript" };
  const lines = Array.from({ length: 4000 }, (_, i) => `Speaker ${i % 2 ? "B" : "A"}: turn ${i} about onboarding in the pilot.`);
  lines[3500] = "Speaker A: the quokka budget comes from the second pilot.";
  const text = lines.join("\n");
  const first = await tool(base, "memory_save_document", { ...meta, text: lines.slice(0, 2000).join("\n") });
  const second = await tool(base, "memory_save_document", { ...meta, text: lines.slice(2000).join("\n"), append_to_version: first.result?.data.version });
  check("documents: a long text saved in two pieces", second.result?.data.bytes === Buffer.byteLength(text) && Number(second.result?.data.parts) > 1, second);
  let read = "";
  let next: { part: number; offset: number; join: string } | undefined = { part: 1, offset: 0, join: "" };
  while (next) {
    const page: ToolAnswer = await tool(base, "memory_read_document", { slug: "pilot-call", part: next.part, offset: next.offset });
    const data = page.result?.data as { content?: string; next?: typeof next } | undefined;
    read += (data?.content ?? "") + (data?.next?.join ?? "");
    next = data?.next;
  }
  check("documents: read back exactly, page by page", read === text, read.length);
  const found = await tool(base, "memory_search", { query: "quokka budget" });
  check("documents: found by search", found.result?.text.includes("quokka") === true, found);
  const gone = await tool(base, "memory_delete_document", { slug: "pilot-call", version: second.result?.data.version });
  check("documents: deleted", gone.result?.data.deleted === true, gone);
}

async function storageOff(name: string, opts: { bucket: boolean; secret: boolean }): Promise<void> {
  const w = await start(name, opts);
  try {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["memory_request_upload", { filename: "a.pdf", mime_type: "application/pdf", size: 1, sha256: "0".repeat(64) }],
      ["memory_complete_upload", { upload_id: "x", description: "x" }],
      ["memory_get_file", { slug: "a" }],
      ["memory_delete_file", { slug: "a", version: "x" }],
      ["memory_clean_up_files", {}],
    ];
    for (const [t, input] of calls) {
      const out = await tool(w.base, t, input);
      check(`${t} answers NOT_CONFIGURED`, out.code === "NOT_CONFIGURED", out);
    }
    const res = await fetch(`${w.base}/files/download/x`);
    check("/files/ answers 404 and says storage is off", res.status === 404 && (await res.text()).includes("not set up"), res.status);
    const wrote = await tool(w.base, "memory_append", { path: "topics/snoozly.md", lines: ["[stated] Snoozly sells mattresses."] });
    const searched = await tool(w.base, "memory_search", { query: "mattresses" });
    check("memory tools work as before", wrote.ok && searched.result?.data.count === 1, [wrote, searched]);
    await documents(w.base);
  } finally {
    await w.stop();
  }
}

await storageOn();
await storageOff("No FILES bucket", { bucket: false, secret: true });
await storageOff("No FILE_URL_SECRET", { bucket: true, secret: false });
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
