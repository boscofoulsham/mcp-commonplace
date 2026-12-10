// Writes scripts/live-check/corpus.generated.json (git-ignored): the fictional benchmark corpus as one
// { path: content } object, bundled into measure-worker.ts so requests do not pay to parse it.
// Usage: node scripts/live-check/build-corpus.ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { snapshotFromDir } from "../../src/cli/brief.ts";
import { BENCH_ROOT, REPO_ROOT } from "../../bench/env.ts";

const snapshot = await snapshotFromDir(join(BENCH_ROOT, "corpus"));
const files = Object.fromEntries(snapshot.files.map((f) => [f.path, f.content]));
await writeFile(join(REPO_ROOT, "scripts", "live-check", "corpus.generated.json"), `${JSON.stringify(files)}\n`);
process.stdout.write(`${Object.keys(files).length} files\n`);
