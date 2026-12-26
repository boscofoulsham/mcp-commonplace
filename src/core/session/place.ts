// Picks the file for a new fact when the calling agent gave no path. A file is chosen only when its name (or the lines
// already in it) make it the clear home for the fact's subject; otherwise the agent is asked.
import { sectionOf } from "../paths.ts";
import { roughKeys, USER, type Statement } from "./statement.ts";
import { entityOf, type FileHead, type MemoryView } from "./view.ts";

export type Placement = { path: string; why: string } | { path: null; why: string; options: string[] };

const PREFERENCE = /\b(?:prefers?|likes?|dislikes?|hates?|loves?|wants?|always|never|favou?rite|avoids?|style|tone|format|spelling|rather)\b/i;
/** A file wins only if it is ahead of the next one by this much. */
const MARGIN = 0.3;

export function placeFact(s: Statement, key: string | undefined, view: MemoryView): Placement {
  const lead = s.items[0];
  if (lead?.t === USER) {
    const [own, why] = PREFERENCE.test(s.text) ? ["preferences.md", "it is how the user likes things done"] : ["profile.md", "it is about the user"];
    if (!lead.loose) return { path: own, why };
    // "The user shops at Tideglow", "The user invites for Snoozly expire": a person or a thing, and the words do not say which.
    // Facts about the person start with "The user", so without "the" a file the line names comes first.
    const the = /^\P{L}*the\b/iu.test(s.text);
    const named = new Set(s.items.flatMap((i) => (i.file ? [i.file] : [])));
    const files = view.heads.map((h) => h.path).filter((p) => named.has(`@${entityOf(p)}`));
    if (the && files.length === 0) return { path: own, why };
    if (the || files.length === 0) return { path: null, why: "it may be about the user or about what a product has for its users", options: [...files.slice(0, 2), own] };
  }

  if (key) {
    const holders = new Set(view.withKey(key).map((l) => l.path));
    if (holders.size === 1) return { path: [...holders][0]!, why: `that file already holds ${key}` };
  }

  const words = new Set(s.items.filter((i) => !i.value && !i.name).map((i) => i.t));
  const mentioned = new Map<string, number>();
  s.items.forEach((i, at) => {
    if (i.file && !mentioned.has(i.file)) mentioned.set(i.file, at);
  });
  const scored: Array<{ head: FileHead; score: number }> = [];
  for (const head of view.heads) {
    const at = mentioned.get(`@${entityOf(head.path)}`);
    let score = at === undefined ? 0 : at === 0 ? 2 : 1.4;
    if (score === 0) {
      // Files inside a project belong to it even if their own name is something else, e.g. projects/snoozly/overview.md.
      const project = /^projects\/([^/]+)\//.exec(head.path)?.[1];
      if (project && s.items.some((i) => i.name && i.t === roughKeys(project)[0])) score = 1.2;
    }
    if (score === 0) continue;
    const vocabulary = new Set([...roughKeys(`${head.name} ${head.description}`), ...view.linesIn(head.path).flatMap((l) => roughKeys(l.fact.text))]);
    let hits = 0;
    for (const w of words) if (vocabulary.has(w)) hits++;
    scored.push({ head, score: score + (words.size > 0 ? hits / words.size : 0) });
  }
  scored.sort((a, b) => b.score - a.score || (a.head.path < b.head.path ? -1 : 1));
  const [best, next] = scored;
  if (best && (!next || best.score - next.score >= MARGIN)) return { path: best.head.path, why: "that file is about its subject" };
  if (best) {
    return { path: null, why: "more than one file could hold it", options: scored.slice(0, 3).map((x) => x.head.path) };
  }

  // No file has the subject's name. If every line that starts with this subject is in one file, that is its home.
  if (lead && !lead.value) {
    const homes = new Map<string, number>();
    for (const l of view.near(s.text)) {
      if (l.closed || view.statement(l.fact).items[0]?.t !== lead.t) continue;
      homes.set(l.path, (homes.get(l.path) ?? 0) + 1);
    }
    const list = [...homes].sort((a, b) => b[1] - a[1]);
    const first = list[0];
    if (first && list.length === 1 && (first[1] >= 2 || lead.name || /^\p{Lu}/u.test(s.text.slice(lead.start)))) {
      return { path: first[0], why: "the other lines about its subject are there" };
    }
    if (first) return { path: null, why: "lines about its subject are in more than one file", options: list.slice(0, 3).map(([p]) => p) };
  }
  // Last, a topic or area whose description covers most of the fact's words.
  const byTopic = view.heads
    .filter((h) => ["topics", "areas"].includes(sectionOf(h.path)))
    .map((h) => {
      const d = new Set(roughKeys(`${h.name} ${h.description} ${h.aliases.join(" ")}`));
      let hits = 0;
      for (const w of words) if (d.has(w)) hits++;
      return { path: h.path, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || (a.path < b.path ? -1 : 1));
  if (byTopic[0] && byTopic[0].hits >= 2 && byTopic[0].hits > (byTopic[1]?.hits ?? 0)) return { path: byTopic[0].path, why: "that file's description covers it" };
  return { path: null, why: "no file is clearly about its subject", options: byTopic.slice(0, 3).map((x) => x.path) };
}
