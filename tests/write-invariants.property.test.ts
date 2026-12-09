// Property test for the temporal write rules: seeded random sequences of real tool calls (append, supersede by
// key and by line_id, str_replace, write, delete) with random metadata edits, checking after every accepted call
// that the rules SECURITY.md states still hold:
//   A. every line that starts after today is announced by a line current today whose until: is that start, whose
//      superseded_by: names it and whose key is the same, and was written by memory_supersede;
//   B. no fact current today ends on a later date without such a successor;
//   C. memory_supersede and memory_append never add a second current value for a key;
//   D. no line current today is hidden by an edit, except by a valid supersede.
// Each seed is fixed, so a failure reproduces exactly; the failing call sequence is printed.
import { describe, expect, it } from "vitest";
import { factKey, parseMemoryFile } from "../src/core/format.ts";
import { currentByKey, isCurrentAt, isLiveAt } from "../src/core/temporal.ts";
import { TOOLS } from "../src/core/tools.ts";
import { MemoryError, type ToolContext, type ToolOutput } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const NOW = new Date("2026-12-09T10:00:00Z");
const TODAY = "2026-12-09";
const DATES = ["2026-01-01", "2026-12-01", "2026-12-09", "2026-12-10", "2027-01-15", "2027-03-01", "2099-01-01"];
const KEYS = ["k.one", "k.two", "k.three"];
const PATH = "areas/x.md";
const BASE = `---
name: x
description: Fictional test file.
---
- [stated] Launch is 3 March 2027. <!-- by:a at:2026-11-02 key:k.one -->
- [stated] Office is in Leeds. <!-- by:a at:2026-11-02 key:k.two -->
- [stated] Built with Expo. <!-- by:a at:2026-11-02 -->
- [stated] Team is five people. <!-- by:a at:2026-11-02 key:k.three -->
- [stated] The old office was in York. <!-- by:a at:2026-01-01 until:2026-06-01 -->
- [stated] Uses Supabase for storage.
`;

function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

function setField(raw: string, field: string, value: string | null): string {
  const m = /<!--(.*)-->\s*$/.exec(raw);
  if (!m) return value === null ? raw : `${raw.replace(/\s+$/, "")} <!-- ${field}:${value} -->`;
  let body = (m[1] ?? "").replace(new RegExp(`\\s${field}:\\S+`), "");
  if (value !== null) body = body.replace(/\s*$/, ` ${field}:${value} `);
  return `${raw.slice(0, m.index)}<!--${body.replace(/\s+$/, " ")}-->`;
}

async function call(ctx: ToolContext, name: string, input: Record<string, unknown>): Promise<ToolOutput> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(ctx, input);
}

function liveKeyCounts(content: string): Map<string, number> {
  const facts = parseMemoryFile(content).facts;
  const out = new Map<string, number>();
  for (const d of DATES.filter((x) => x >= TODAY)) {
    for (const [k, l] of currentByKey(facts, d)) out.set(`${k}@${d}`, Math.max(out.get(`${k}@${d}`) ?? 0, l.length));
  }
  return out;
}

/** Lines memory_supersede wrote with a future start, by id, with the text and start it wrote. */
type Planned = Map<string, { text: string; start: string }>;

function violations(content: string, before: string | undefined, op: string, plannedBySupersede: Planned): string[] {
  const out: string[] = [];
  const facts = parseMemoryFile(content).facts;
  const byId = new Map(facts.map((f) => [f.id, f]));
  for (const f of facts) {
    const start = f.from ?? f.at;
    if (start && start > TODAY) {
      const p = f.supersedes ? byId.get(f.supersedes) : undefined;
      if (!p || !isCurrentAt(p, TODAY) || p.until !== start || p.supersededBy !== f.id || p.key !== f.key) out.push(`A unannounced: ${f.raw}`);
      const written = plannedBySupersede.get(f.id);
      if (!written || written.text !== factKey(f.text) || written.start !== start) out.push(`A not written by memory_supersede: ${f.raw}`);
    }
    if (isCurrentAt(f, TODAY) && f.until && f.until > TODAY) {
      const s = f.supersededBy ? byId.get(f.supersededBy) : undefined;
      if (!s || s.supersedes !== f.id || (s.from ?? s.at) !== f.until || s.key !== f.key) out.push(`B future end: ${f.raw}`);
    }
  }
  if (before !== undefined && (op === "memory_supersede" || op === "memory_append")) {
    const b = liveKeyCounts(before);
    for (const [k, n] of liveKeyCounts(content)) if (n > 1 && n > (b.get(k) ?? 0)) out.push(`C ${op} key clash: ${k} has ${n}`);
  }
  if (before !== undefined) {
    for (const w of parseMemoryFile(before).facts) {
      if (!isLiveAt(w, TODAY)) continue;
      for (const c of facts.filter((f) => f.id === w.id || factKey(f.text) === factKey(w.text))) {
        if (isLiveAt(c, TODAY)) continue;
        const s = c.supersededBy ? byId.get(c.supersededBy) : undefined;
        if (!(s && s.supersedes === c.id && isLiveAt(s, TODAY) && s.key === (w.key ?? s.key))) out.push(`D hidden: ${w.raw} -> ${c.raw}`);
      }
    }
  }
  return out;
}

async function runSeed(seed: number, runs: number): Promise<string[]> {
  const rnd = random(seed);
  const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)] as T;
  // Deletes or rewords a line, or changes one to three metadata fields at once (so combined edits, such as
  // claiming another line's id while closing this one, are reached).
  const mutateLine = (raw: string, ids: string[]): string | null => {
    const r = rnd();
    if (r < 0.08) return null;
    let line = r < 0.16 ? raw.replace(/\] (\S+)/, "] Really $1") : raw;
    const changes = 1 + Math.floor(rnd() * 3);
    for (let i = 0; i < changes; i++) {
      const f = pick(["until", "from", "superseded_by", "supersedes", "key", "id", "at"]);
      if (rnd() < 0.3) {
        line = setField(line, f, null);
        continue;
      }
      const v = f === "key" ? pick(KEYS) : ["superseded_by", "supersedes", "id"].includes(f) ? pick([...ids, "Ldeadbeef"]) : pick(DATES);
      line = setField(line, f, v);
    }
    return line;
  };

  const found: string[] = [];
  for (let run = 0; run < runs && found.length === 0; run++) {
    const store = new InMemoryStore();
    await store.seed({ [PATH]: BASE });
    const ctx: ToolContext = { store, actor: { client: "fuzz", user: "fuzz" }, now: () => NOW };
    const planned: Planned = new Map();
    const trace: string[] = [];
    for (let step = 0; step < 14; step++) {
      const file = await store.get(PATH);
      const content = file?.content;
      const ids = content ? parseMemoryFile(content).facts.map((f) => f.id) : [];
      const r = rnd();
      let op: string;
      let input: Record<string, unknown>;
      if (!file || content === undefined) {
        op = "memory_write";
        input = { path: PATH, content: BASE.split("\n").map((l) => (l.startsWith("- ") ? (mutateLine(l, ids) ?? "") : l)).join("\n") };
      } else if (r < 0.18) {
        op = "memory_append";
        const k = rnd() < 0.6 ? ` <!-- key:${pick(KEYS)} -->` : "";
        input = { path: PATH, lines: [`[stated] Fact ${Math.floor(rnd() * 5)} here.${k}`] };
      } else if (r < 0.45) {
        op = "memory_supersede";
        const from = rnd() < 0.5 ? pick(DATES.filter((d) => d >= "2026-12-01")) : undefined;
        const k = rnd() < 0.3 ? ` <!-- key:${pick(KEYS)} -->` : "";
        input = { path: PATH, new_line: `[stated] Value ${Math.floor(rnd() * 50)}.${k}`, ...(from ? { from } : {}) };
        if (rnd() < 0.5) input.key = pick(KEYS);
        else input.line_id = pick(ids.length > 0 ? ids : ["Lx"]);
      } else if (r < 0.75) {
        op = "memory_str_replace";
        const lines = content.split("\n");
        const factIdx = lines.map((l, i) => (l.startsWith("- ") ? i : -1)).filter((i) => i >= 0);
        if (factIdx.length === 0) continue;
        const i = pick(factIdx);
        const span = rnd() < 0.5 && lines[i + 1]?.startsWith("- ") ? 2 : 1;
        const oldBlock = lines.slice(i, i + span);
        const both = rnd() < 0.4;
        let newBlock = oldBlock.map((l, j) => (j === 0 || both ? mutateLine(l, ids) : l)).filter((l): l is string => l !== null);
        if (span === 2 && rnd() < 0.2) {
          const k = pick(KEYS);
          newBlock = oldBlock.map((l) => setField(l, "key", k));
        }
        input = { path: PATH, old: `${oldBlock.join("\n")}\n`, new: newBlock.length > 0 ? `${newBlock.join("\n")}\n` : "", version: file.version };
      } else if (r < 0.95) {
        op = "memory_write";
        const lines = content
          .split("\n")
          .map((l) => (l.startsWith("- ") && rnd() < 0.3 ? mutateLine(l, ids) : l))
          .filter((l): l is string => l !== null);
        input = { path: PATH, content: lines.join("\n"), version: file.version };
      } else {
        op = "memory_delete";
        input = { path: PATH, version: file.version };
      }
      try {
        const out = await call(ctx, op, input);
        trace.push(`${op} ${JSON.stringify(input)}`);
        const after = await store.get(PATH);
        if (op === "memory_supersede" && after) {
          const newId = (out.data?.new_line as { line_id?: string } | undefined)?.line_id;
          const f = parseMemoryFile(after.content).facts.find((x) => x.id === newId);
          const start = f ? (f.from ?? f.at ?? "") : "";
          if (f && start > TODAY) planned.set(f.id, { text: factKey(f.text), start });
        }
        if (after) {
          const bad = violations(after.content, content, op, planned);
          if (bad.length > 0) found.push(`seed ${seed} run ${run}: ${bad.join("; ")}\nBEFORE\n${content ?? ""}\nAFTER\n${after.content}\n  ${trace.join("\n  ")}`);
        }
      } catch (e) {
        if (!(e instanceof MemoryError)) throw e;
      }
    }
  }
  return found;
}

// CI runs 4 seeds; WRITE_FUZZ_SEEDS and WRITE_FUZZ_RUNS run a longer search locally.
const SEEDS = Number(process.env.WRITE_FUZZ_SEEDS ?? 4);
const RUNS = Number(process.env.WRITE_FUZZ_RUNS ?? 250);

describe("temporal write rules hold under random tool sequences", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`seed ${seed}`, async () => {
      expect(await runSeed(seed, RUNS)).toEqual([]);
    }, 600_000);
  }
});
