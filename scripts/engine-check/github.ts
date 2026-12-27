// A stand-in for the parts of GitHub the server uses: sign-in, the contents API and the GraphQL calls. One
// repository in memory. Request paths start with the host they were meant for.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { MEMORY_ROOTS } from "../../src/core/paths.ts";

const sha = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

export interface FakeGitHub {
  base: string;
  files: Map<string, string>;
  /** Commit messages, oldest first. */
  commits: string[];
  snapshots: number;
  /** Milliseconds to keep back the answer to a file write, after the write has happened. */
  holdWrites: number;
  close: () => Promise<void>;
}

interface Entry {
  name: string;
  type: string;
  mode: number;
  oid: string;
  object: Record<string, unknown>;
}

function tree(files: Map<string, string>, prefix = ""): Entry[] {
  const out = new Map<string, Entry>();
  for (const [path, text] of files) {
    if (!path.startsWith(prefix)) continue;
    const [name, ...rest] = path.slice(prefix.length).split("/") as [string, ...string[]];
    if (out.has(name)) continue;
    if (rest.length === 0) {
      out.set(name, { name, type: "blob", mode: 0o100644, oid: sha(text), object: { oid: sha(text), text, byteSize: Buffer.byteLength(text), isBinary: false, isTruncated: false } });
      continue;
    }
    const entries = tree(files, `${prefix}${name}/`);
    const oid = sha(entries.map((e) => `${e.name} ${e.oid}`).join("\n"));
    out.set(name, { name, type: "tree", mode: 0o40000, oid, object: { oid, entries } });
  }
  return [...out.values()];
}

/** Signing in with the code "user-<id>" gives the account with that id. */
export async function fakeGitHub(seed: Record<string, string>): Promise<FakeGitHub> {
  const files = new Map(Object.entries(seed));
  const commits: string[] = [];
  const head = (): string => createHash("sha1").update(`head ${commits.length}`).digest("hex");
  const state = { snapshots: 0, holdWrites: 0 };
  const answer = (method: string, path: string, auth: string, raw: string): [number, unknown] => {
    if (path === "/github.com/login/oauth/access_token") {
      const code = /user-\d+/.exec(raw)?.[0];
      return [200, { access_token: `token-for-${code}`, token_type: "bearer", scope: "read:user" }];
    }
    if (path === "/api.github.com/user") {
      const id = Number(/token-for-user-(\d+)/.exec(auth)?.[1]);
      return [200, { id, login: `person-${id}` }];
    }
    const body = (raw === "" ? {} : JSON.parse(raw)) as Record<string, unknown>;
    if (path === "/api.github.com/graphql") {
      const query = String(body.query);
      if (query.startsWith("query MemoryLastCommit")) {
        // An hour old, whatever happened: the nightly tidy waits for half an hour of quiet.
        const target = { oid: head(), committedDate: new Date(Date.now() - 3_600_000).toISOString(), messageHeadline: "an earlier change" };
        return [200, { data: { repository: { ref: { target } } } }];
      }
      if (query.startsWith("query MemoryAbsent")) {
        const asked = Object.entries(body.variables as Record<string, string>).filter(([k]) => /^p\d+$/.test(k));
        return [200, { data: { repository: Object.fromEntries(asked.map(([k, v]) => [k, files.has(v.slice(v.indexOf(":") + 1)) ? { oid: "there" } : null])) } }];
      }
      if (!query.startsWith("mutation")) {
        state.snapshots++;
        const entries = tree(files);
        // The root as a list, and the memory folders with their contents next to it.
        const folders = Object.fromEntries(MEMORY_ROOTS.map((r) => [r, entries.find((e) => e.name === r)?.object ?? null]));
        return [200, { data: { repository: { isEmpty: files.size === 0, ref: { target: { oid: head(), tree: { entries: query.startsWith("query MemoryFull") ? entries : entries.map((e) => (e.type === "tree" ? { ...e, object: {} } : e)) } } }, ...folders } } }];
      }
      const input = (body.variables as { input: { expectedHeadOid: string; message: { headline: string }; fileChanges: { additions: { path: string; contents: string }[]; deletions: { path: string }[] } } }).input;
      if (input.expectedHeadOid !== head()) return [200, { errors: [{ type: "STALE_DATA", message: "stale" }] }];
      for (const a of input.fileChanges.additions) files.set(a.path, Buffer.from(a.contents, "base64").toString());
      for (const d of input.fileChanges.deletions) files.delete(d.path);
      commits.push(JSON.stringify(input.message));
      return [200, { data: { createCommitOnBranch: { commit: { oid: head() } } } }];
    }
    const file = decodeURIComponent(/^\/api\.github\.com\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(path)?.[1] ?? "");
    if (file === "") return [404, { message: "Not Found" }];
    const now = files.get(file);
    if (method === "GET") return now === undefined ? [404, { message: "Not Found" }] : [200, { type: "file", sha: sha(now), encoding: "base64", content: Buffer.from(now).toString("base64") }];
    if ((body.sha ?? undefined) !== (now === undefined ? undefined : sha(now))) return [409, { message: `${file} does not match sha` }];
    commits.push(String(body.message));
    if (method === "DELETE") {
      files.delete(file);
      return [200, {}];
    }
    const text = Buffer.from(String(body.content), "base64").toString();
    files.set(file, text);
    return [now === undefined ? 201 : 200, { content: { sha: sha(text) } }];
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const [status, body] = answer(req.method ?? "GET", new URL(req.url ?? "/", "http://x").pathname, req.headers.authorization ?? "", Buffer.concat(chunks).toString());
      const wait = req.method === "PUT" || req.method === "DELETE" ? state.holdWrites : 0;
      setTimeout(() => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body)), wait);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    files,
    commits,
    get snapshots() {
      return state.snapshots;
    },
    get holdWrites() {
      return state.holdWrites;
    },
    set holdWrites(ms) {
      state.holdWrites = ms;
    },
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
