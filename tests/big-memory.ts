// An invented memory the size of a well-used one: 78 files, about 3,400 lines, about 835 KB, so lines are long.
// Everything in it is made up from the word lists below; the same seed always gives the same files.
const NAMES = ["Alma", "Bruno", "Celia", "Dario", "Edith", "Farid", "Greta", "Hugo", "Ines", "Jonas", "Klara", "Leon", "Mira", "Nils", "Olga", "Pablo"];
const PLACES = ["Leeds", "Hull", "Porto", "Ghent", "Malmo", "Turin", "Cork", "Bath"];
const THINGS = [
  "mattress", "pillow", "duvet", "warehouse", "supplier", "invoice", "launch", "website", "newsletter", "contract", "budget", "roadmap", "interview",
  "courier", "returns", "pricing", "workshop", "catalogue", "photo shoot", "support queue", "investor update", "trade fair", "packaging", "loyalty scheme",
];
const VERBS = ["reviewed", "moved", "signed", "delayed", "approved", "measured", "rewrote", "cancelled", "ordered", "tested", "compared", "documented"];
const EXTRAS = [
  "because the earlier plan did not survive contact with the numbers", "after two calls and a long thread about who owns the decision",
  "which should be read together with the notes on the spring range", "so the team can stop asking the same question every Monday",
  "and the draft is kept with the other drafts until someone objects", "although nobody has checked whether the old figure still applies",
  "with a short summary for the people who were not in the room", "and a reminder to look again before the end of the quarter",
];
// Made-up words, a few of them common and most of them rare, as in real notes: it is the middling ones that make
// comparing lines expensive.
const SYLLABLES = ["ba", "cor", "del", "fin", "gra", "hal", "jun", "kel", "lom", "mer", "nov", "pra", "quil", "ros", "sten", "tur", "vel", "wic", "yar", "zon"];
const WORDS = Array.from({ length: 1_500 }, (_, i) => `${SYLLABLES[i % 20]}${SYLLABLES[Math.floor(i / 20) % 20]}${SYLLABLES[(i * 7 + Math.floor(i / 400)) % 20]}`);
const KEYS = ["owner", "status", "budget.total", "launch.date", "team.size", "price.standard"];

function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function bigMemory(files = 78, lines = 36, seed = 7): Record<string, string> {
  const next = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
  const n = (from: number, to: number): number => from + Math.floor(next() * (to - from + 1));
  const day = (): string => `2026-${String(n(1, 11)).padStart(2, "0")}-${String(n(1, 28)).padStart(2, "0")}`;
  const value = (): string => pick([`£${n(2, 90) * 100}`, `${n(3, 60)} people`, `${n(2, 95)}%`, `on ${n(1, 28)} October 2026`, `every ${n(2, 9)} weeks`, `${n(10, 400)} units`]);
  const word = (): string => WORDS[Math.floor(next() ** 2 * WORDS.length)] as string;
  const clause = (): string => `${pick(NAMES)} ${pick(VERBS)} the ${pick(THINGS)} for ${pick(PLACES)} at ${value()} with the ${word()} ${word()} and ${word()}`;
  const line = (rule: boolean): string => {
    let text = rule ? `Never change the ${pick(THINGS)} for ${pick(PLACES)} before ${pick(NAMES)} has agreed` : clause();
    while (text.length < 190) text += `, ${next() < 0.3 ? pick(EXTRAS) : `the ${word()} ${word()} and ${word()} ${word()}`}${next() < 0.4 ? `; ${clause()}` : ""}`;
    const key = next() < 0.06 ? ` key:${pick(KEYS)}` : "";
    return `- [${pick(["stated", "inferred", "observed"])}] ${text}. <!-- by:sample at:${day()}${key} -->`;
  };
  const out: Record<string, string> = {};
  const paths = ["profile.md", "preferences.md", "topics/agent-lessons.md"];
  for (let i = 0; paths.length < files; i++) {
    paths.push([`areas/area-${i}.md`, `people/${pick(NAMES).toLowerCase()}-${i}.md`, `projects/project-${i}/overview.md`, `topics/topic-${i}.md`][i % 4] as string);
  }
  for (const path of paths) {
    const guidance = path === "preferences.md" || path === "topics/agent-lessons.md";
    const body: string[] = [];
    for (let i = 0; i < lines; i++) {
      if (i % 14 === 0) body.push("", `## ${pick(THINGS)} in ${pick(PLACES)}`, "");
      body.push(line(guidance && i % 2 === 0));
    }
    out[path] = `---\nname: ${path.replace(/^.*\/|\.md$/g, "").replaceAll("-", " ")}\ndescription: Invented notes about the ${pick(THINGS)} in ${pick(PLACES)}\nupdated: 2026-11-01\n---\n${body.join("\n")}\n`;
  }
  return out;
}
