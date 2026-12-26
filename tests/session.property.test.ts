// Property test for session saving: seeded random sequences of saves, nightly tidies, undos (also of undos, and with
// other edits in between) and plain appends. After every step:
//   A. a save or a tidy loses no line: every fact text that was in a file is still in that file;
//   B. an undo loses nothing for good: a line it takes out is still in the records under evals/saves/;
//   C. no line stops being current without a successor, and following successors ends at a current line (seeded history aside);
//   D. an undo straight after a change restores every byte, and a refused call changes nothing;
//   F. a save closes no line that was not named by id, by its exact text or by key, and a tidy only one whose text is kept;
//   G. an added fact comes back with at most 3 similar lines, each current and where it says; sending the fact again with
//      one of them in replaces never stores it twice;
//   H. every bullet keeps its own wrapped lines and sub-bullets, a line that replaces another stands under the same nearest
//      heading or unindented label, and a tidy folds no bullet that has more text below its first line;
//   E. an [inferred] line never closes a [stated] or [observed] one, and the same call twice changes nothing.
// Each seed is fixed, so a failure reproduces; the failing sequence is printed. Fictional data only.
import { describe, expect, it } from "vitest";
import { HEADING, itemEnd, parseMemoryFile, startsItem, textBelow } from "../src/core/format.ts";
import type { FactResult } from "../src/core/session/plan.ts";
import { bulletAt, plainText } from "../src/core/session/lines.ts";
import { runTidy } from "../src/core/session/tidy.ts";
import { TOOLS } from "../src/core/tools.ts";
import { MemoryError, type FactLine, type ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-12-09T03:17:00Z");
const file = (name: string, body: string): string => `---\nname: ${name}\ndescription: Facts about ${name}\nsources: [seed]\nupdated: 2026-11-02\n---\n${body}`;
const SEED: Record<string, string> = {
  "areas/snoozly.md": file("Snoozly", "- [stated] Snoozly launches on 3 March 2027. <!-- by:x at:2026-11-02 key:snoozly.launch -->\n- [observed] Snoozly costs 4 pounds a month. <!-- by:x at:2026-11-02 -->\n\n## History\n\n- [stated] Snoozly costs 3 pounds a month. <!-- by:x at:2026-01-02 until:2026-11-02 -->\n"),
  "areas/tideglow.md": file("Tideglow", "- [stated] Tideglow costs 9 pounds.\n- [stated] Tideglow costs 9 pounds.").replace(/\n/g, "\r\n"),
  "people/priya-example.md": file("Priya Example", "- [stated] Priya Example leads support. <!-- by:x at:2026-11-02 -->\n"),
  "topics/wrapped.md": file(
    "Wrapped",
    "- [stated] Snoozly costs 4 pounds\n  a month. <!-- by:x at:2026-11-02 -->\n- [stated] Snoozly costs 4 pounds\n  a week.\nLaunch:\n- [stated] Rules for Tideglow:\n  - no nuts\n  - [stated] Tideglow costs 9 pounds.\n- [stated] Rules for Tideglow:\n  - [stated] Tideglow closes on Mondays,\n    except in December.\n\n    - [stated] Tideglow has 2 beta testers.\n- [stated] Priya Example leads support\nin Leeds.\n- [stated] Priya Example leads support\nTeam:\n- [stated] Dana Wray leads design.\n",
  ),
  "profile.md": file("Alex Example", "- [stated] Alex Example founded Snoozly.\n"),
};

function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s / 0x80000000;
  };
}

type Files = Record<string, string>;
const factsIn = (files: Files): Array<{ path: string; f: FactLine }> => Object.entries(files).flatMap(([path, c]) => parseMemoryFile(c).facts.map((f) => ({ path, f })));
const isOpen = (f: FactLine): boolean => !f.until && !f.supersededBy;

/** Bullets of more than one line, and labels, as people write them by hand. */
const blocks = (subject: string, n: number): string[] => [
  `- [stated] ${subject} costs ${n} pounds\n  a month.\n`,
  `- [stated] ${subject} costs ${n} pounds\n  a month <!-- by:x at:2026-11-02 -->\n`,
  `- [stated] ${subject} leads support\nin Leeds.\n`,
  `- [observed] ${subject} has a plan:\n  - [stated] ${subject} costs ${n} pounds.\n    - [stated] ${subject} has ${n} beta testers.\n\n  More about it.\n`,
  `- [stated] ${subject} costs ${n} pounds.\nPrices:\n- [stated] ${subject} costs ${n + 1} pounds.\n`,
  `- [stated] ${subject} has a plan:\n  \`\`\`\n- example\n  \`\`\`\n  See above.\n`,
];
const rowsOf = (content: string): string[] => content.replace(/\r\n/g, "\n").split("\n");
/** What stands indented below a fact, without comments and tags that a save may rewrite, and without lines that replaced a sub-bullet. */
const ownLines = (rows: string[], line: number): string => rows.slice(line, itemEnd(rows, line - 1)).filter((r) => r.trim() && !/<!--.* supersedes:/.test(r)).map((r) => r.replace(/\s*<!--.*-->\s*$/, "").replace(/\[(stated|observed|inferred)\]/, "")).join("\n");
/** The nearest line above that is a heading or text without an indent. */
function labelAbove(rows: string[], line: number): string {
  let fence = false;
  let label = "";
  for (const r of rows.slice(0, line - 1)) {
    if (/^\s{0,3}```/.test(r)) fence = !fence;
    else if (!fence && r.trim() && (HEADING.test(r) || (!/^\s/.test(r) && !startsItem(r)))) label = r;
  }
  return label;
}

/** A key without a dot closes a line only in the file the fact goes in: the one given, or the one it names. */
const keyCounts = (s: Record<string, unknown>, path: string): boolean =>
  String(s.key).includes(".") || (s.path === undefined ? path.includes(String(s.text).split(/['\s]/)[0]!.toLowerCase()) : s.path === path);

const SEEDS = Number(process.env.SESSION_SEEDS ?? 80);
const STEPS = 14;

async function run(seed: number): Promise<{ saves: number; undone: number; refused: number; folded: number; superseded: number; followed: number; beside: number }> {
  const next = random(seed * 7919 + 17);
  for (let i = 0; i < 5; i++) next();
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const store = new InMemoryStore();
  await store.seed(SEED);
  let now = START;
  const ctx: ToolContext = { store, actor: { client: "tester", user: "alex" }, now: () => new Date(now) };
  const call = (name: string, input: Record<string, unknown>) => TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  const all = async (evals = false): Promise<Files> => Object.fromEntries((await store.snapshot({ includeEvals: evals })).files.map((f) => [f.path, f.content]));
  const log: string[] = [];
  const count = { saves: 0, undone: 0, refused: 0, folded: 0, superseded: 0, followed: 0, beside: 0 };
  const ids: string[] = [];
  let lastSave = "";
  /** An added fact and one of its similar lines, to follow the advice "call again with replaces". */
  let advice = null as { fact: Record<string, unknown>; path: string; replaces: string } | null;
  /** Steps that must come next: after a copy, often a tidy that folds it and an undo of the save that wrote the first one. */
  const queued: Array<"tidy" | "undo"> = [];
  let last: { id: string; before: Files } | null = null;

  const fact = async (): Promise<Record<string, unknown>> => {
    const n = 2 + Math.floor(next() * 4);
    const subject = pick(["Snoozly", "Tideglow", "Priya Example", "Dana Wray"]);
    const text = pick([
      `${subject} costs ${n} pounds${pick(["", " a month"])}.`,
      `${subject} costs £${n} per month.`,
      `${subject} launches on ${n} March 2027.`,
      `${subject} has ${n} beta testers.`,
      `${subject} leads ${pick(["support", "design", "support in Leeds"])}.`,
      `${subject} has a plan at ${n} pounds a month.`,
      `${subject} ${pick(["has", "is"])} a manager${pick(["", " in Leeds", " of trains"])}.`,
      `${subject} uses ${pick(["C++", "C#", "C++ and C#", "C++ or C#"])}.`,
      `${subject} prefers ${pick(["morning meetings", "meetings in the morning"])}.`,
      `${subject}'s launch moved from ${n} March 2027 to ${n + 1} March 2027.`,
    ]);
    const files = await all();
    const lines = factsIn(files);
    const wholes = lines.map((x) => bulletAt(rowsOf(files[x.path]!), x.f).whole);
    return {
      text,
      tag: pick(["stated", "stated", "observed", "inferred"]),
      ...(next() < 0.4 ? { path: pick(["areas/snoozly.md", "areas/tideglow.md", "people/dana-wray.md", "topics/new.md"]) } : {}),
      ...(next() < 0.2 ? { key: pick(["snoozly.launch", "snoozly.price", "tideglow.price", "price", "price"]) } : {}),
      ...(next() < 0.3 ? { replaces: next() < 0.3 ? "none" : pick([pick(lines).f.id, pick(lines).f.text, pick(wholes)]) } : {}),
    };
  };

  for (let step = 0; step < STEPS; step++) {
    now += Math.floor(next() * 2) * DAY;
    const before = await all();
    const forced = queued.shift();
    const roll = forced === "tidy" ? 0.6 : forced === "undo" ? 0.8 : next();
    let op = "";
    let undo = false;
    let sent: Array<Record<string, unknown>> = [];
    let changed: string | null = null;
    try {
      if (roll < 0.5) {
        const followed = advice && next() < 0.5 ? advice : null;
        const facts = followed ? [{ ...followed.fact, replaces: followed.replaces }] : await Promise.all(Array.from({ length: 1 + Math.floor(next() * 3) }, fact));
        advice = null;
        sent = facts;
        op = `save ${JSON.stringify(facts)}`;
        const out = (await call("memory_save_session", { facts })).data as { save_id: string | null; results: FactResult[] };
        op += ` -> ${out.results.map((r) => r.action).join(",")}`;
        count.superseded += out.results.filter((r) => r.action === "superseded").length;
        changed = out.save_id;
        const after = await all();
        // G. Similar lines are current lines, and following the advice does not store the fact twice.
        out.results.forEach((r, i) => {
          expect((r.similar ?? []).length, op).toBeLessThanOrEqual(3);
          for (const l of r.similar ?? []) {
            const f = parseMemoryFile(after[l.path]!).facts.find((x) => x.line === l.line);
            expect(f && isOpen(f) && f.id === l.id && l.text === bulletAt(rowsOf(after[l.path]!), f).whole, `${op}\n${JSON.stringify(l)}`).toBe(true);
          }
          if (r.action === "added" && r.similar) {
            const l = pick(r.similar);
            advice = { fact: facts[i]!, path: r.path!, replaces: `${l.path}#${l.id}` };
          }
        });
        if (followed) {
          const copies = (files: Files): number => factsIn(files).filter((x) => isOpen(x.f) && plainText(x.f.text) === plainText(followed.fact.text as string)).length;
          // Unless the first copy was undone or closed since.
          if (factsIn(before).some((x) => x.path === followed.path && isOpen(x.f) && plainText(x.f.text) === plainText(followed.fact.text as string))) expect(copies(after), `${op}\n${log.join("\n")}`).toBeLessThanOrEqual(copies(before));
          if (out.results[0]!.action === "superseded") count.followed++;
        }
        // E. The same call again changes nothing, whatever was in it.
        const again = (await call("memory_save_session", { facts })).data as { commit: string | null; results: Array<{ action: string }> };
        expect(again.commit, `${op} then ${again.results.map((r) => r.action).join(",")}\n${log.join("\n")}`).toBeNull();
        expect(await all(), op).toEqual(after);
        if (changed) {
          count.saves++;
          lastSave = changed;
        }
      } else if (roll < 0.7) {
        op = "tidy";
        const out = await runTidy({ store, now: new Date(now), maxEdits: forced ? 20 : pick([1, 20]) });
        if (out.status === "done") {
          changed = out.save_id;
          count.folded += out.plan.folded.length;
        }
      } else if (roll < 0.85 && ids.length > 0) {
        undo = true;
        const id = forced && lastSave ? lastSave : next() < 0.3 ? ids[ids.length - 1]! : pick(ids);
        op = `undo ${id}`;
        changed = ((await call("memory_undo", { save_id: id })).data as { save_id: string }).save_id;
        count.undone++;
        // D. Straight after the change: byte for byte.
        if (last?.id === id) expect(await all(), op).toEqual(last.before);
      } else if (next() < 0.4) {
        // Someone writes a bullet of several lines by hand, at the top or the end of a file, in the line endings it has.
        const path = pick(Object.keys(before).filter((p) => p !== "profile.md"));
        const block = pick(blocks(pick(["Snoozly", "Tideglow", "Priya Example"]), 2 + Math.floor(next() * 4)));
        op = `write ${path} ${JSON.stringify(block)}`;
        const f = (await store.get(path))!;
        const rows = rowsOf(f.content);
        const start = rows.indexOf("---", 1) + 1;
        const body = rows.slice(start).join("\n");
        const text = [...rows.slice(0, start), next() < 0.5 ? block + body : `${body.replace(/\n*$/, "\n")}${block}`].join("\n");
        await store.put(path, f.content.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text, f.version, { tool: "memory_write", actor: ctx.actor });
      } else if (next() < 0.5) {
        op = "append";
        await call("memory_append", { path: pick(["areas/snoozly.md", "people/priya-example.md"]), lines: [`[stated] ${pick(["Snoozly", "Priya Example"])} has code ${Math.floor(next() * 1e6)}.`] });
      } else {
        // Another app writes a stored text into another file; on the same day the two lines get the same id.
        const open = factsIn(await all()).filter((x) => isOpen(x.f));
        const at = new Date(now).toISOString().slice(0, 10);
        const today = open.filter((x) => x.f.at === at);
        const copy = pick(today.length > 0 ? today : open);
        if (next() < 0.5) queued.push("tidy", "undo");
        op = `copy "${copy.f.text}"`;
        await call("memory_append", { path: pick(["areas/snoozly.md", "people/priya-example.md", "topics/copies.md"].filter((p) => p !== copy.path)), lines: [`[stated] ${copy.f.text}`] });
      }
    } catch (err) {
      if (!(err instanceof MemoryError)) throw new Error(`seed ${seed} step ${step} ${op}\n${log.join("\n")}`, { cause: err });
      count.refused++;
      op += ` !${err.code}`;
      expect(await all(), op).toEqual(before);
    }
    log.push(op);
    if (changed) ids.push(changed);
    const after = await all();
    if (JSON.stringify(after) !== JSON.stringify(before)) last = changed ? { id: changed, before } : null;

    const problems: string[] = [];
    // A CRLF file stays one, to its last line.
    if (/(^|[^\r])\n|\r(?!\n)/.test(after["areas/tideglow.md"]!)) problems.push(`mixed line endings: ${JSON.stringify(after["areas/tideglow.md"])}`);
    const now_ = factsIn(after);
    const records = undo ? Object.entries(await all(true)).filter(([p]) => p.startsWith("evals/saves/")).map(([, c]) => c).join("\n") : "";
    const total = (facts: Array<{ path: string; f: FactLine }>, x: { path: string; f: FactLine }): number => facts.filter((y) => y.path === x.path && y.f.text === x.f.text).length;
    const was = factsIn(before);
    for (const x of was) {
      const [rows, mine] = [rowsOf(before[x.path]!), now_.filter((z) => z.path === x.path && z.f.text === x.f.text)];
      if (changed && !undo && !mine.some((z) => ownLines(rowsOf(after[x.path]!), z.f.line) === ownLines(rows, x.f.line))) problems.push(`its lines changed: ${x.path} ${x.f.raw}`);
      if (total(now_, x) < total(was, x) && !(undo && records.includes(JSON.stringify(x.f.text).slice(1, -1)))) problems.push(`lost: ${x.path} ${x.f.raw}`);
      const y = now_.find((z) => z.path === x.path && z.f.id === x.f.id);
      if (isOpen(x.f) && y && !isOpen(y.f)) {
        const bullet = bulletAt(rows, x.f);
        const texts = new Set([x.f.text, bullet.sentence, bullet.whole, `${bullet.sentence} ${bullet.below ?? ""}`].map(plainText));
        const folded = op === "tidy";
        if (folded && textBelow(rows, x.f.line - 1)) problems.push(`folded with more text below: ${x.path} ${x.f.raw}`);
        const replacing = roll < 0.5 ? now_.find((z) => z.path === y.path && z.f.id === y.f.supersededBy && z.f.supersedes === y.f.id && !was.some((w) => w.path === z.path && w.f.id === z.f.id)) : undefined;
        if (replacing) {
          const r = rowsOf(after[y.path]!);
          if (labelAbove(r, replacing.f.line) !== labelAbove(r, y.f.line)) problems.push(`under another label: ${y.path} ${replacing.f.raw}`);
          count.beside++;
        }
        const named = roll < 0.5 ? sent.some((s) => s.replaces === y.f.id || s.replaces === `${y.path}#${y.f.id}` || (s.replaces !== undefined && texts.has(plainText(s.replaces as string))) || (s.key !== undefined && s.key === x.f.key && keyCounts(s, x.path))) : undo || now_.some((z) => z.f.id === y.f.supersededBy && plainText(z.f.text) === plainText(y.f.text));
        if (!named) problems.push(`closed without being named: ${y.f.raw}`);
        const successor = now_.filter((z) => z.f.id === y.f.supersededBy && !(z.path === y.path && z.f.line === y.f.line));
        if (successor.length === 0) problems.push(`closed without a successor: ${y.f.raw}`);
        else if (!undo && y.f.tag !== "inferred" && successor.every((z) => z.f.tag === "inferred")) problems.push(`closed by an inferred line: ${y.f.raw}`);
      }
    }
    // Following the successors from a closed line ends at a current one, never at the line itself or in a circle.
    const leads = (x: FactLine, seen: Set<FactLine>): boolean =>
      isOpen(x) || now_.some((z) => z.f.id === x.supersededBy && !seen.has(z.f) && leads(z.f, seen.add(z.f)));
    for (const x of now_) if (x.f.supersededBy && !leads(x.f, new Set([x.f]))) problems.push(`leads to no current line: ${x.path} ${x.f.raw}`);
    if (problems.length > 0) throw new Error(`seed ${seed} step ${step}\n${problems.join("\n")}\n${log.join("\n")}`);
  }
  return count;
}

describe("random saves, tidies and undos", () => {
  it(`keep the rules over ${SEEDS} sequences of ${STEPS} steps`, { timeout: Math.max(120_000, SEEDS * 200) }, async () => {
    const total = { saves: 0, undone: 0, refused: 0, folded: 0, superseded: 0, followed: 0, beside: 0 };
    for (let seed = 1; seed <= SEEDS; seed++) {
      const c = await run(seed);
      for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += c[k];
    }
    // The sequences must really exercise each path.
    for (const [k, n] of Object.entries(total)) expect(n, `${k}: ${JSON.stringify(total)}`).toBeGreaterThan(10);
  });
});
