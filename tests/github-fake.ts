// A small GitHub: snapshots, one-commit writes and the Contents API over a map of files. The hooks spoil its answers.
/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub's answers and tool results, spoilt or read at will */
import { createHash } from "node:crypto";
import { COMMIT_MUTATION, base64ToUtf8, utf8ToBase64 } from "../src/store/github.ts";
import { gitBlobSha } from "../src/store/memory.ts";
import { absentAnswer, snapshotAnswer, type TreeNode } from "./snapshot-fake.ts";

export class FakeGitHub {
  requests: string[] = [];
  head = 1;
  subject = "memory: memory_append areas/snoozly.md";
  at = "2026-12-09T10:00:00Z";
  readonly files: Map<string, string>;
  /** Files whose bytes are not text; `files` has them as GitHub's GraphQL shows them. */
  readonly bytes = new Map<string, Buffer>();
  /** Changes what the snapshot says about one path; undefined leaves the entry out. */
  node: (path: string, node: TreeNode) => TreeNode | undefined = (_, n) => n;
  /** Changes what the Contents API says about one path. */
  contents: (path: string, json: any) => unknown = (_, j) => j;
  /** Changes a whole snapshot answer. */
  answer: (json: any) => unknown = (j) => j;
  /** Runs after a commit was made; throw or return a response to lose its answer. */
  committed: () => Response | undefined = () => undefined;
  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files));
  }
  addBytes(path: string, bytes: Buffer): void {
    this.bytes.set(path, bytes);
    this.files.set(path, bytes.toString("utf8"));
  }
  private async sha(path: string): Promise<string> {
    const bytes = this.bytes.get(path);
    if (!bytes) return gitBlobSha(this.files.get(path)!);
    return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  }
  private async tree(prefix: string): Promise<TreeNode[]> {
    const names = new Set([...this.files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length).split("/")[0]!));
    const nodes = await Promise.all(
      [...names].map(async (name) => {
        const text = this.files.get(prefix + name);
        const node: TreeNode = text === undefined
          ? { name, type: "tree", mode: 0o040000, object: { entries: await this.tree(`${prefix}${name}/`) } }
          : { name, type: "blob", mode: 0o100644, object: { oid: await this.sha(prefix + name), text, isTruncated: false, isBinary: false, byteSize: text.length } };
        return this.node(prefix + name, node);
      }),
    );
    return nodes.filter((n) => n !== undefined);
  }
  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith("/graphql")) {
      const path = decodeURIComponent(u.pathname.split("/contents/")[1]!);
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { sha?: string; content: string };
        this.requests.push(`put ${path}`);
        if ((this.files.has(path) ? await this.sha(path) : undefined) !== body.sha) return Response.json({ message: "sha does not match" }, { status: 409 });
        this.files.set(path, base64ToUtf8(body.content));
        this.bytes.delete(path);
        this.head++;
        return Response.json({ content: { sha: await this.sha(path) } });
      }
      this.requests.push(`get ${path}`);
      const text = this.files.get(path);
      return text === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(this.contents(path, { type: "file", encoding: "base64", content: this.bytes.get(path)?.toString("base64") ?? utf8ToBase64(text), sha: await this.sha(path) }));
    }
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { input: { expectedHeadOid: string; message: { headline: string }; fileChanges: { additions: Array<{ path: string; contents: string }>; deletions: Array<{ path: string }> } } } };
    const snapshot = snapshotAnswer(query, variables as unknown as Record<string, string>, `h${this.head}`, await this.tree(""));
    if (snapshot) {
      this.requests.push("snapshot");
      return Response.json(this.answer(snapshot));
    }
    const absent = absentAnswer(query, variables as unknown as Record<string, string>, (p) => [...this.files.keys()].some((f) => f === p || f.startsWith(`${p}/`)));
    if (absent) {
      this.requests.push("absent");
      return Response.json(absent);
    }
    if (query === COMMIT_MUTATION) {
      this.requests.push("commit");
      if (variables.input.expectedHeadOid !== `h${this.head}`) return Response.json({ errors: [{ type: "STALE_DATA", message: "stale" }] });
      for (const a of variables.input.fileChanges.additions) {
        this.files.set(a.path, base64ToUtf8(a.contents));
        this.bytes.delete(a.path);
      }
      for (const d of variables.input.fileChanges.deletions) this.files.delete(d.path);
      this.subject = variables.input.message.headline;
      this.head++;
      return this.committed() ?? Response.json({ data: { createCommitOnBranch: { commit: { oid: `h${this.head}` } } } });
    }
    this.requests.push("last commit");
    return Response.json({ data: { repository: { ref: { target: { oid: `h${this.head}`, committedDate: this.at, messageHeadline: this.subject } } } } });
  };
}
