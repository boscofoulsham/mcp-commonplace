// Property test for the temporal write rules: seeded random sequences of real tool calls (append, sometimes with
// from:, until:, id:, at: or supersedes: in its comment; supersede by key and by line_id; str_replace; write; delete)
// with random metadata edits, checking after every accepted call that the rules SECURITY.md states still hold:
//   A. every line that starts after today is announced by a line current today whose until: is that start, whose
//      superseded_by: names it and whose key is the same, and was written by memory_supersede;
//   B. no fact current today ends on a later date without such a successor;
//   C. in a file, memory_append holds back, and memory_supersede refuses, a second current value for a key;
//   D. no line current today is hidden by an edit, except by a valid supersede.
// Two files, so lines can be moved between them; whole-file writes also duplicate and reorder lines, edit the
// frontmatter and switch to CRLF. Each seed is fixed, so a failure reproduces exactly; the failing call sequence
// is printed.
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
const PATHS = ["areas/x.md", "areas/y.md"];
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
    // Math.imul keeps the multiply in 32 bits; a plain * loses low bits past 2^53 and collapses the sequence.
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    // Divide by 2^31, not 2^31 - 1: s can be 0x7fffffff, and a result of exactly 1 would make pick() return undefined.
    return s / 0x80000000;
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

function violations(path: string, content: string, before: string | undefined, op: string, plannedBySupersede: Planned): string[] {
  const out: string[] = [];
  const facts = parseMemoryFile(content).facts;
  const byId = new Map(facts.map((f) => [f.id, f]));
  for (const f of facts) {
    const start = f.from ?? f.at;
    if (start && start > TODAY) {
      const p = f.supersedes ? byId.get(f.supersedes) : undefined;
      if (!p || !isCurrentAt(p, TODAY) || p.until !== start || p.supersededBy !== f.id || p.key !== f.key) out.push(`A unannounced: ${f.raw}`);
      const written = plannedBySupersede.get(`${path}#${f.id}`);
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
    const oldFacts = parseMemoryFile(before).facts;
    const oldTextById = new Map(oldFacts.map((f) => [f.id, factKey(f.text)]));
    for (const w of oldFacts) {
      if (!isLiveAt(w, TODAY)) continue;
      // A copy of w after the edit: the line that kept its id, or a line with its text under an id that did not
      // carry that text before (a new id, or one claimed from another line). Old lines that already had this text
      // under their own id are separate facts, not w.
      const copies = facts.filter((f) => f.id === w.id || (factKey(f.text) === factKey(w.text) && oldTextById.get(f.id) !== factKey(f.text)));
      // The fact is fine if some copy is still current, or some copy was closed by a valid supersede (its
      // successor points back, is current and has the same key). Otherwise it was hidden (or deleted, which
      // leaves no copy and is allowed: it shows in the diff). Only memory_supersede may close a further line against
      // a current line that already points back at the first one it replaced.
      const replaced = (c: (typeof copies)[number]): boolean => {
        const s = c.supersededBy ? byId.get(c.supersededBy) : undefined;
        return s !== undefined && (s.supersedes === c.id || (op === "memory_supersede" && s.supersedes !== undefined && c.supersedes !== s.id && (c.until ?? "9999") <= TODAY)) && isLiveAt(s, TODAY) && (w.key === undefined || s.key === w.key) && (c.key === undefined || s.key === c.key);
      };
      if (copies.length === 0 || copies.some((c) => isLiveAt(c, TODAY) || replaced(c))) continue;
      out.push(`D hidden: ${w.raw} -> ${copies.map((c) => c.raw).join(" | ")}`);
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

  // Whole-file rewrites: mutate lines, and sometimes duplicate, reorder, move a line in from the other file,
  // edit the frontmatter or switch to CRLF line endings.
  const rewrite = (content: string, ids: string[], other: string | undefined): string => {
    let lines = content
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => (l.startsWith("- ") && rnd() < 0.3 ? mutateLine(l, ids) : l))
      .filter((l): l is string => l !== null);
    const factAt = () => lines.map((l, i) => (l.startsWith("- ") ? i : -1)).filter((i) => i >= 0);
    const r = rnd();
    const facts = factAt();
    if (r < 0.15 && facts.length > 0) {
      const i = pick(facts);
      lines.splice(i, 0, lines[i] as string);
    } else if (r < 0.3 && facts.length > 1) {
      const i = pick(facts);
      const [moved] = lines.splice(i, 1);
      lines.splice(pick(factAt()), 0, moved as string);
    } else if (r < 0.45 && other) {
      const fromOther = other.replace(/\r\n/g, "\n").split("\n").filter((l) => l.startsWith("- "));
      if (fromOther.length > 0) lines.splice(pick(facts.length > 0 ? facts : [lines.length]), 0, pick(fromOther));
    } else if (r < 0.55) {
      lines = lines.map((l) => (l.startsWith("description:") ? "description: Edited description." : l));
    } else if (r < 0.65) {
      // Re-key one half of a planned change, keeping its until:, supersedes: and superseded_by:.
      const linked = lines.map((l, i) => (/supersedes:|superseded_by:/.test(l) ? i : -1)).filter((i) => i >= 0);
      if (linked.length > 0) {
        const i = pick(linked);
        lines[i] = setField(lines[i] as string, "key", pick(KEYS));
      }
    }
    const text = lines.join("\n");
    return rnd() < 0.15 ? text.replace(/\n/g, "\r\n") : text;
  };

  const found: string[] = [];
  for (let run = 0; run < runs && found.length === 0; run++) {
    const store = new InMemoryStore();
    await store.seed(Object.fromEntries(PATHS.map((p) => [p, BASE])));
    const ctx: ToolContext = { store, actor: { client: "fuzz", user: "fuzz" }, now: () => NOW };
    const planned: Planned = new Map();
    const trace: string[] = [];
    for (let step = 0; step < 16; step++) {
      const path = pick(PATHS);
      const otherPath = PATHS.find((p) => p !== path) as string;
      const file = await store.get(path);
      const content = file?.content;
      const other = (await store.get(otherPath))?.content;
      const ids = content ? parseMemoryFile(content).facts.map((f) => f.id) : [];
      const r = rnd();
      let op: string;
      let input: Record<string, unknown>;
      if (!file || content === undefined) {
        op = "memory_write";
        input = { path, content: rewrite(BASE, ids, other) };
      } else if (r < 0.18) {
        op = "memory_append";
        // Sometimes one or two fields that append must refuse or limit (a future from:, an at: other than today,
        // history and ids), so dropping one of those refusals breaks a rule here.
        const tokens = rnd() < 0.6 ? [`key:${pick(KEYS)}`] : [];
        if (rnd() < 0.4) {
          const extra = 1 + Math.floor(rnd() * 2);
          for (let i = 0; i < extra; i++) {
            const f = pick(["from", "until", "id", "at", "supersedes"]);
            tokens.push(`${f}:${f === "id" || f === "supersedes" ? pick([...ids, "Lcafe0001"]) : pick(DATES)}`);
          }
        }
        const comment = tokens.length > 0 ? ` <!-- ${tokens.join(" ")} -->` : "";
        input = { path, lines: [`[stated] Fact ${Math.floor(rnd() * 5)} here.${comment}`] };
      } else if (r < 0.42) {
        op = "memory_supersede";
        const from = rnd() < 0.5 ? pick(DATES.filter((d) => d >= "2026-12-01")) : undefined;
        const k = rnd() < 0.3 ? ` <!-- key:${pick(KEYS)} -->` : "";
        input = { path, new_line: `[stated] Value ${Math.floor(rnd() * 50)}.${k}`, ...(from ? { from } : {}) };
        if (rnd() < 0.5) input.key = pick(KEYS);
        else input.line_id = pick(ids.length > 0 ? ids : ["Lx"]);
      } else if (r < 0.7) {
        op = "memory_str_replace";
        const lines = content.split("\n");
        const factIdx = lines.map((l, i) => (l.startsWith("- ") ? i : -1)).filter((i) => i >= 0);
        if (factIdx.length === 0) continue;
        const i = pick(factIdx);
        const span = rnd() < 0.5 && lines[i + 1]?.startsWith("- ") ? 2 : 1;
        const oldBlock = lines.slice(i, i + span);
        const both = rnd() < 0.4;
        let newBlock = oldBlock.map((l, j) => (j === 0 || both ? mutateLine(l, ids) : l)).filter((l): l is string => l !== null);
        const pairMove = span === 2 ? rnd() : 1;
        if (pairMove < 0.2) {
          const k = pick(KEYS);
          newBlock = oldBlock.map((l) => setField(l, "key", k));
        } else if (pairMove < 0.4) {
          newBlock = [oldBlock[1] as string, oldBlock[0] as string];
        }
        input = { path, old: `${oldBlock.join("\n")}\n`, new: newBlock.length > 0 ? `${newBlock.join("\n")}\n` : "", version: file.version };
      } else if (r < 0.95) {
        op = "memory_write";
        input = { path, content: rewrite(content, ids, other), version: file.version };
      } else {
        op = "memory_delete";
        input = { path, version: file.version };
      }
      try {
        const out = await call(ctx, op, input);
        trace.push(`${op} ${JSON.stringify(input)}`);
        const after = await store.get(path);
        // Forget planned lines that are gone from this file (deleted, reworded, redated or the file deleted), so a
        // line that later reappears with that id, text and start must have been written by memory_supersede again.
        const present = new Set((after ? parseMemoryFile(after.content).facts : []).map((f) => `${path}#${f.id}\u0000${factKey(f.text)}\u0000${f.from ?? f.at ?? ""}`));
        for (const [k, v] of [...planned]) if (k.startsWith(`${path}#`) && !present.has(`${k}\u0000${v.text}\u0000${v.start}`)) planned.delete(k);
        if (op === "memory_supersede" && after) {
          const newId = (out.data?.new_line as { line_id?: string } | undefined)?.line_id;
          const f = parseMemoryFile(after.content).facts.find((x) => x.id === newId);
          const start = f ? (f.from ?? f.at ?? "") : "";
          if (f && start > TODAY) planned.set(`${path}#${f.id}`, { text: factKey(f.text), start });
        }
        if (after) {
          const bad = violations(path, after.content, content, op, planned);
          if (bad.length > 0) {
            found.push(`seed ${seed} run ${run}: ${bad.join("; ")}\nBEFORE\n${content ?? ""}\nAFTER\n${after.content}\n  ${trace.join("\n  ")}`);
          }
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
