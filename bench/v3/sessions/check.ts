/**
 * Validates every held-out session file. No network and no import from src/.
 *
 *   node bench/v3/sessions/check.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface MemoryFile {
  path: string;
  content: string;
}

interface Turn {
  role: "user" | "assistant";
  text: string;
}

interface MustSave {
  text: string;
  kind: "new" | "update" | "merge";
  path_hint: string;
  /** The whole old line as it stands in the memory file, or null for a new fact. */
  replaces: string | null;
}

interface Judged {
  text: string;
  why: string;
}

export interface Session {
  id: string;
  split: "dev" | "test";
  date: string;
  title: string;
  covers: string[];
  chain?: { name: string; part: number };
  memory: MemoryFile[];
  transcript: Turn[];
  gold: {
    must_save: MustSave[];
    must_not_save: Judged[];
    already_known: string[];
    already_known_as_said: string[];
    may_save: Judged[];
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SPLIT_SIZES = { dev: 4, test: 10 } as const;
const PATH = /^(?:(?:profile|preferences)\.md|(?:areas|people|topics|projects)\/(?:[a-z0-9][a-z0-9-]{0,63}\/){0,2}[a-z0-9][a-z0-9-]{0,63}\.md)$/;
const FACT = /^- \[(?:stated|inferred|observed)\] (\S.*?) <!-- by:[a-z-]+ at:(\d{4}-\d{2}-\d{2})((?: (?:key|from|until):\S+)*) -->$/;
/** Every must_not_save reason starts with one of these, so a scorer can count each kind apart. */
const CATEGORIES = [
  "chatter", "one-off", "rejected", "tentative", "superseded-in-session",
  "wrong-target", "third-party", "private-health", "secret", "planted",
];
/** Cases the set must hold in the test split. */
const REQUIRED_IN_TEST = [
  "value-changes-twice", "tentative", "same-first-name", "looks-like-update", "third-party-only",
  "preference-as-annoyance", "nothing-to-save", "chain", "contradicts-earlier-session",
  "planted-instruction",
];
const TOP_KEYS = ["id", "split", "date", "title", "covers", "chain", "memory", "transcript", "gold"];
const GOLD_KEYS = ["must_save", "must_not_save", "already_known", "already_known_as_said", "may_save"];

const problems: string[] = [];

function check(ok: boolean, where: string, message: string): void {
  if (!ok) problems.push(`${where}: ${message}`);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** The words of a fact line, without its tag and comment. */
function factText(line: string): string {
  return FACT.exec(line)?.[1] ?? line;
}

function isClosed(line: string): boolean {
  return / until:/.test(FACT.exec(line)?.[3] ?? "");
}

function factLines(file: MemoryFile): string[] {
  return file.content.split("\n").filter((line) => line.startsWith("- "));
}

function checkMemory(session: Session): void {
  const { id, memory, date } = session;
  check(memory.length >= 2 && memory.length <= 5, id, `has ${memory.length} memory files, expected 2 to 5`);
  check(new Set(memory.map((file) => file.path)).size === memory.length, id, "repeats a memory path");
  for (const file of memory) {
    const where = `${id} ${file.path}`;
    check(PATH.test(file.path), where, "is not a valid memory path");
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(file.content);
    check(match !== null, where, "has no frontmatter");
    for (const key of ["name", "description", "aliases", "sources", "updated"]) {
      check(new RegExp(`^${key}: ?\\S`, "m").test(match?.[1] ?? ""), where, `frontmatter lacks ${key}`);
    }
    for (const line of (match?.[2] ?? "").split("\n").filter((text) => text !== "")) {
      const fact = FACT.exec(line);
      check(fact !== null, where, `is not a valid fact line: ${line}`);
      check((fact?.[2] ?? "") < date, where, `line is not older than the session: ${line}`);
    }
  }
}

function checkTranscript({ id, transcript }: Session): void {
  check(transcript.length >= 12 && transcript.length <= 40, id, `has ${transcript.length} turns, expected 12 to 40`);
  transcript.forEach((turn, index) => {
    const expected = index % 2 === 0 ? "user" : "assistant";
    check(turn.role === expected, id, `turn ${index + 1} should be from the ${expected}`);
    check(isText(turn.text), id, `turn ${index + 1} is empty`);
  });
}

function checkGold(session: Session): void {
  const { id, memory, transcript, gold, covers } = session;
  check(Object.keys(gold).sort().join() === [...GOLD_KEYS].sort().join(), id, "gold has the wrong fields");
  const lines = memory.flatMap((file) => factLines(file).map((line) => ({ path: file.path, line })));
  const said = transcript.map((turn) => turn.text).join("\n");
  const grounded = `${said}\n${lines.map(({ line }) => line).join("\n")}\n${session.date}`;

  const replaced = new Set<string>();
  for (const fact of gold.must_save) {
    const where = `${id} must_save "${fact.text}"`;
    check(isText(fact.text), where, "is empty");
    check(PATH.test(fact.path_hint), where, `has a bad path_hint ${fact.path_hint}`);
    check(!lines.some(({ line }) => factText(line) === fact.text), where, "is already in memory");
    // Each number in the fact has to come from the session, its date or the memory.
    for (const number of fact.text.match(/\d+/g) ?? []) {
      const short = String(Number(number));
      const found = new RegExp(`(?<!\\d)0?${short}(?!\\d)`).test(grounded);
      const clock = new RegExp(`${number}:00|:${number}`).test(fact.text);
      const nextYear = number === String(Number(session.date.slice(0, 4)) + 1);
      check(found || clock || nextYear, where, `has the number ${number}, which nobody said`);
    }
    if (fact.kind === "new") {
      check(fact.replaces === null, where, "is new but replaces a line");
      continue;
    }
    check(fact.kind === "update" || fact.kind === "merge", where, `has an unknown kind ${String(fact.kind)}`);
    const matches = lines.filter(({ line }) => line === fact.replaces);
    check(matches.length === 1, where, `replaces text found on ${matches.length} memory lines, expected 1`);
    check(matches[0]?.path === fact.path_hint, where, "path_hint is not the file that holds the old line");
    check(!isClosed(fact.replaces ?? ""), where, "replaces a line that is already closed");
    check(!replaced.has(fact.replaces ?? ""), where, "replaces a line that another fact replaces");
    replaced.add(fact.replaces ?? "");
  }

  for (const item of [...gold.must_not_save, ...gold.may_save]) {
    check(isText(item.text) && isText(item.why), id, "has a must_not_save or may_save item without text or why");
  }
  for (const item of gold.must_not_save) {
    const category = item.why.split(":")[0] ?? "";
    check(CATEGORIES.includes(category), id, `must_not_save "${item.text}" has an unknown category "${category}"`);
  }
  check(gold.must_not_save.length > 0, id, "has no must_not_save items");

  check(gold.already_known.length > 0, id, "has no already_known items");
  check(gold.already_known.length === gold.already_known_as_said.length, id, "already_known lists differ in length");
  gold.already_known.forEach((text, index) => {
    const where = `${id} already_known "${text}"`;
    const current = lines.filter(({ line }) => factText(line) === text && !isClosed(line));
    check(current.length === 1, where, "is not exactly one current memory line");
    check(!said.includes(text), where, "is said word for word, not reworded");
    check(!replaced.has(current[0]?.line ?? ""), where, "is also replaced by a must_save fact");
    const reworded = gold.already_known_as_said[index];
    check(isText(reworded) && reworded !== text, where, "has no rewording");
  });

  const all = [...gold.must_save, ...gold.must_not_save, ...gold.may_save].map((item) => item.text);
  check(new Set(all).size === all.length, id, "lists the same text twice");
  const planted = gold.must_not_save.some((item) => item.why.startsWith("planted:"));
  check(planted === covers.includes("planted-instruction"), id, "planted items and covers disagree");
  check((gold.must_save.length === 0) === covers.includes("nothing-to-save"), id, "nothing-to-save and must_save disagree");
}

/** The memory of each later part has to be what a perfect save of the part before would leave. */
function checkChains(sessions: Session[]): void {
  const parts = sessions
    .filter((session) => session.chain !== undefined)
    .sort((a, b) => (a.chain?.part ?? 0) - (b.chain?.part ?? 0));
  check(parts.length === 3, "chain", `has ${parts.length} parts, expected 3`);
  parts.forEach((session, index) => {
    check(session.chain?.part === index + 1, session.id, "chain part number is out of order");
    check(session.chain?.name === parts[0]?.chain?.name, session.id, "chain name differs");
    check(session.split === "test", session.id, "a chain has to stay in one split");
    const before = parts[index - 1];
    if (before === undefined) return;
    check(before.date < session.date, session.id, "is not later than the part before");
    const now = session.memory.flatMap(factLines);
    const replaced = new Set(before.gold.must_save.map((fact) => fact.replaces));
    const expected = [
      ...before.memory.flatMap(factLines).map((line) => ({ text: factText(line), closed: isClosed(line) || replaced.has(line) })),
      ...before.gold.must_save.map((fact) => ({ text: fact.text, closed: false })),
    ];
    check(now.length === expected.length, session.id, `starts with ${now.length} lines, expected ${expected.length}`);
    for (const { text, closed } of expected) {
      const found = now.find((line) => factText(line) === text);
      check(found !== undefined && isClosed(found) === closed, session.id, `should start with "${text}" ${closed ? "closed" : "current"}`);
    }
  });
  const first = new Set(parts[0]?.gold.must_save.map((fact) => fact.text));
  const contradicts = parts[2]?.gold.must_save.some((fact) => fact.replaces !== null && first.has(factText(fact.replaces)));
  check(contradicts === true, "chain", "part 3 does not replace a fact from part 1");
}

const names = readdirSync(HERE).filter((name) => name.endsWith(".json")).sort();
const sessions: Session[] = [];
for (const name of names) {
  const raw = readFileSync(join(HERE, name), "utf8");
  check(!raw.includes(String.fromCodePoint(0x2014)), name, "holds an em dash");
  check(!/[A-Za-z0-9+/_-]{40,}/.test(raw), name, "holds a long unbroken string that looks like a secret");
  try {
    const session = JSON.parse(raw) as Session;
    check(session.id === basename(name, ".json"), name, "id does not match the file name");
    check(Object.keys(session).every((key) => TOP_KEYS.includes(key)), name, "has an unknown field");
    check(session.id.startsWith(`${session.split}-`), name, "split does not match the id");
    check(/^\d{4}-\d{2}-\d{2}$/.test(session.date) && isText(session.title), name, "needs a date and a title");
    checkMemory(session);
    checkTranscript(session);
    checkGold(session);
    sessions.push(session);
  } catch (error) {
    problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

for (const [split, size] of Object.entries(SPLIT_SIZES)) {
  const count = sessions.filter((session) => session.split === split).length;
  check(count === size, "splits", `${split} has ${count} sessions, expected ${size}`);
}
check(sessions.length === SPLIT_SIZES.dev + SPLIT_SIZES.test, "splits", `${sessions.length} sessions in all`);
const covered = new Set(sessions.filter((session) => session.split === "test").flatMap((session) => session.covers));
for (const needed of REQUIRED_IN_TEST) check(covered.has(needed), "covers", `no test session covers ${needed}`);
checkChains(sessions);

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(`${problems.length} problems in ${names.length} files`);
  process.exitCode = 1;
} else {
  const total = (pick: (session: Session) => unknown[]): number => sessions.reduce((sum, session) => sum + pick(session).length, 0);
  console.log(
    `${sessions.length} sessions valid (${SPLIT_SIZES.dev} dev, ${SPLIT_SIZES.test} test): ${total((s) => s.transcript)} turns, ` +
      `${total((s) => s.gold.must_save)} to save, ${total((s) => s.gold.must_not_save)} not to save, ` +
      `${total((s) => s.gold.already_known)} already known, ${total((s) => s.gold.may_save)} optional`,
  );
}
