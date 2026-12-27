// The session tools, memory_append and search look at the same memory: the same files and lines, the same rule for topic
// keys and project folder names, the same embedded text, and one piece of advice for one pair of lines. Invented data only.
import { beforeEach, describe, expect, it } from "vitest";
import { parseMemoryFile } from "../src/core/format.ts";
import { entryKind } from "../src/core/paths.ts";
import { buildCorpus, filterCorpus } from "../src/core/retrieval/index.ts";
import type { FactResult } from "../src/core/session/plan.ts";
import { planTidy, runTidy } from "../src/core/session/tidy.ts";
import { MemoryView } from "../src/core/session/view.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { Snapshot, ToolContext } from "../src/core/types.ts";
import { embeddingText } from "../src/store/index/text.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { resetReconcileState, retrievalDepsFromEnv } from "../src/worker/retrieval.ts";
import { fakeAi, fakeKv, fakeVectorize } from "./index-fakes.ts";

const TODAY = "2026-12-09";
const OLD_DAY = "2026-11-02";
const fact = (text: string, more = "", tag = "stated"): string => `- [${tag}] ${text} <!-- by:claude-work at:${OLD_DAY}${more} -->\n`;
const file = (name: string, description: string, body: string, aliases = ""): string =>
  `---\nname: ${name}\ndescription: ${description}\naliases: [${aliases}]\nsources: [claude-work]\nupdated: ${OLD_DAY}\n---\n${body}`;

const SHOP = "areas/shop.md";
const ALPHA = "projects/alpha/overview.md";
const RENT = "The Shop rents a unit at 4 Dock Street.";
const SEED: Record<string, string> = {
  "profile.md": file("Alex Example", "Who Alex is", fact("Alex Example founded the shop.")),
  [SHOP]: file("Shop", "Prices and opening hours of the shop", `${fact("The Shop pillow costs 29 pounds.")}${fact("The Shop closes at 5pm.", " until:2026-12-01")}\nA plain line about returns.\n\n\`\`\`\n- [stated] Not a fact, an example.\n\`\`\`\n\n## History\n\n${fact("The Shop opens at 10am.")}`),
  [ALPHA]: file("overview", "The mobile app rewrite", `## Dates\n\n${fact("The beta starts on 3 March 2027.")}`),
  "people/dana-wray.md": file("Dana Wray", "Designer", fact("Dana Wray has a birthday on 3 May.", " key:birthday")),
};

interface Out {
  save_id: string | null;
  note?: string;
  results: FactResult[];
}

let store: InMemoryStore;
let ctx: ToolContext;
let ai: ReturnType<typeof fakeAi>;

const call = async (name: string, input: Record<string, unknown>) => TOOLS.find((t) => t.name === name)!.handler(ctx, input);
const save = async (...facts: Array<Record<string, unknown>>) => {
  const out = await call("memory_save_session", { facts: facts.map((f) => ({ tag: "stated", ...f })) });
  return { ...(out.data as unknown as Out), text: out.text };
};
const text = async (path: string): Promise<string> => (await store.get(path))!.content;
const embedded = (): string[] => ai.calls.flatMap((c) => c.inputs.text as string[]);

async function start(seed: Record<string, string>): Promise<void> {
  store = new InMemoryStore();
  await store.seed(seed);
  ai = fakeAi();
  resetReconcileState();
  const env = { AI: ai.ai, VECTORIZE: fakeVectorize(), INDEX_KV: fakeKv(), OAUTH_KV: fakeKv() } as unknown as Env;
  ctx = { store, actor: { client: "claude-work", user: "alex" }, now: () => new Date(`${TODAY}T10:00:00Z`), retrieval: retrievalDepsFromEnv(env, store)! };
}
beforeEach(() => start(SEED));

describe("the same files and lines as search", () => {
  const everything = async (): Promise<Snapshot> => {
    await call("memory_save_document", { title: "Lease", description: "The lease of the shop unit", source_url: "urn:note:lease", source_type: "other", text: `# Lease\n\n- [stated] ${RENT}\n\nThe Shop pillow costs 29 pounds.\n` });
    await save({ text: "The Shop has a van.", path: SHOP });
    return store.snapshot({ includeEvals: true });
  };

  it("sees the memory files search sees, line for line, and no document, file or log", async () => {
    const snap = await everything();
    const kinds = snap.files.map((f) => f.path.split("/")[0]);
    expect(kinds).toContain("docs");
    expect(kinds).toContain("evals");
    const view = new MemoryView(snap.files, TODAY);
    const corpus = buildCorpus(snap, new Date(`${TODAY}T10:00:00Z`)).filter((d) => entryKind(d.path) === "memory");
    expect(view.heads.map((h) => h.path).sort()).toEqual([...new Set(corpus.map((d) => d.path))].sort());
    const lines = [...view.all()];
    const found = new Map(corpus.map((d) => [`${d.path}#${d.lineId}`, d]));
    for (const l of lines) expect(found.get(`${l.path}#${l.fact.id}`)).toMatchObject({ line: l.fact.line, text: l.fact.text });
    // What a save may compare with is what search returns today, less any line under History that nobody dated.
    const current = filterCorpus(corpus, { asOf: TODAY, includeHistory: false, now: ctx.now() }).filter((d) => d.tag !== null && !d.fileLevel && d.section !== "History");
    expect(lines.filter((l) => l.open).map((l) => l.fact.id).sort()).toEqual(current.map((d) => d.lineId).sort());
  });

  it("does not take a document's text for a stored fact, in a save or a tidy", async () => {
    await everything();
    const { results } = await save({ text: RENT, path: SHOP });
    expect(results[0]).toMatchObject({ action: "added", path: SHOP });
    expect((results[0]!.similar ?? []).every((l) => !/^(docs|files|evals)\//.test(l.path))).toBe(true);
    const plan = planTidy(new MemoryView((await store.snapshot({ includeEvals: true })).files, TODAY));
    expect(plan.folded).toEqual([]);
    expect(JSON.stringify(plan.decisions)).not.toMatch(/"(docs|files|evals)\//);
  });
});

describe("the index after a save", () => {
  const wanted = async (paths: string[]): Promise<string[]> =>
    buildCorpus(await store.snapshot(), new Date(`${TODAY}T10:00:00Z`)).filter((d) => paths.includes(d.path)).map(embeddingText).sort();

  it("embeds what a full reindex would: project folder, file, heading and description", async () => {
    const { save_id } = await save({ text: "Alpha supports tablets.", path: ALPHA }, { text: "The Shop pillow costs 35 pounds.", replaces: "The Shop pillow costs 29 pounds." });
    expect(embedded().sort()).toEqual(await wanted([ALPHA, SHOP]));
    expect(embedded()).toContain("alpha > overview > Dates (The mobile app rewrite): Alpha supports tablets.");
    // An undo removes what is gone, and embeds nothing it had before.
    const before = embedded().length;
    await call("memory_undo", { save_id });
    expect(embedded().length).toBe(before);
    expect((await call("memory_search", { query: "tablets" })).text).not.toContain("supports tablets");
  });
});

describe("a topic key means the same everywhere", () => {
  // "birthday" is another attribute in another person's file; "shop.price" names its subject.
  it("does not close a line in some file because a fact without a path has the same plain key", async () => {
    const before = await text("people/dana-wray.md");
    const { results } = await save({ text: "Lee Marsh has a birthday on 9 June.", key: "birthday" });
    expect(results[0]).toMatchObject({ action: "needs_decision" });
    expect(results[0]!.paths).toBeDefined();
    expect(await text("people/dana-wray.md")).toBe(before);
  });

  it("adds a plain key to another file, as memory_append does", async () => {
    const { results } = await save({ text: "Lee Marsh has a birthday on 9 June.", key: "birthday", path: "people/lee-marsh.md" });
    expect(results[0]).toMatchObject({ action: "added", path: "people/lee-marsh.md" });
    expect(parseMemoryFile(await text("people/lee-marsh.md")).facts[0]).toMatchObject({ key: "birthday" });
    expect(parseMemoryFile(await text("people/dana-wray.md")).facts[0]!.until).toBeUndefined();
  });

  it("still closes the one line with a dotted key, wherever it is, and one with a plain key in the file given", async () => {
    await start({ ...SEED, [SHOP]: file("Shop", "Prices", fact("A pillow is 29 pounds.", " key:shop.price")) });
    expect((await save({ text: "A pillow is 35 pounds.", key: "shop.price" })).results[0]).toMatchObject({ action: "superseded", path: SHOP });
    expect((await save({ text: "Dana Wray has a birthday on 4 May.", key: "birthday", path: "people/dana-wray.md" })).results[0]).toMatchObject({ action: "superseded" });
  });

  it("lists lines under one plain key only within one file, in a tidy", async () => {
    const lee = file("Lee Marsh", "Buyer", fact("Lee grows vegetables.", " key:birthday"));
    const keyed = (files: Record<string, string>): string[] => planTidy(new MemoryView(Object.entries(files).map(([path, content]) => ({ path, content, version: "v" })), TODAY)).decisions.filter((d) => d.kind === "same_key").map((d) => d.key!);
    expect(keyed({ ...SEED, "people/lee-marsh.md": lee })).toEqual([]);
    expect(keyed({ ...SEED, "people/dana-wray.md": SEED["people/dana-wray.md"] + fact("Dana grows vegetables.", " key:birthday") })).toEqual(["birthday"]);
    const dotted = (s: string): string => s.replace("key:birthday", "key:team.lead");
    expect(keyed({ ...SEED, "people/dana-wray.md": dotted(SEED["people/dana-wray.md"]!), "people/lee-marsh.md": dotted(lee) })).toEqual(["team.lead"]);
  });
});

describe("a project's folder name is a name of its files", () => {
  it("decides the file when the project has one", async () => {
    expect((await save({ text: "The app of Alpha supports tablets." })).results[0]).toMatchObject({ action: "added", path: ALPHA });
  });

  it("asks when the one word is only the first of a sentence, and offers the file", async () => {
    await start({ ...SEED, "projects/research/overview.md": file("overview", "Interviews", fact("Lee Marsh books the interviews.")) });
    for (const t of ["Research suggests side sleepers need firmer pillows.", "Pillows are on trend. Research suggests firmer ones."]) {
      expect((await save({ text: t })).results[0]).toMatchObject({ action: "needs_decision", path: null, paths: expect.arrayContaining(["projects/research/overview.md"]) as string[] });
    }
    expect((await save({ text: "Lee Marsh leads Research." })).results[0]).toMatchObject({ action: "added", path: "projects/research/overview.md" });
  });

  it("asks which one when the project has more, and offers them", async () => {
    await start({ ...SEED, "projects/alpha/topics/testing.md": file("testing", "Who tests it", fact("Lee Marsh tests the builds.")) });
    const { results } = await save({ text: "Alpha supports tablets." });
    expect(results[0]).toMatchObject({ action: "needs_decision" });
    expect(results[0]!.paths).toEqual(expect.arrayContaining([ALPHA, "projects/alpha/topics/testing.md"]));
  });

  it("goes to the file of the project that has the name itself", async () => {
    await start({ ...SEED, "projects/alpha/topics/plan.md": file("Alpha", "The plan", fact("Lee Marsh tests the builds.")) });
    expect((await save({ text: "Alpha supports tablets." })).results[0]).toMatchObject({ action: "added", path: "projects/alpha/topics/plan.md" });
  });

  it("still needs a capital for a one-word name", async () => {
    expect((await save({ text: "The alpha version supports tablets." })).results[0]).toMatchObject({ action: "needs_decision" });
  });
});

describe("one pair of lines, one piece of advice", () => {
  const OLD = "The Shop pillow costs 29 pounds.";
  const NEW = "The Shop pillow now costs 35 pounds.";
  const OTHER = "If both are true, do nothing.";

  it("both tools save the line, name the old one, and say the same about when to close it", async () => {
    const appended = await call("memory_append", { path: SHOP, lines: [`[stated] ${NEW}`] });
    const flagged = (appended.data as { possible_updates: Array<{ line_id: string; path: string }> }).possible_updates;
    await start(SEED);
    const saved = await save({ text: NEW, path: SHOP });
    expect(saved.results[0]!.action).toBe("added");
    expect(saved.results[0]!.similar!.map((l) => `${l.path}#${l.id}`)).toEqual(expect.arrayContaining(flagged.map((u) => `${u.path}#${u.line_id}`)));
    expect(flagged).toHaveLength(1);
    for (const said of [appended.text, saved.text, saved.note!]) {
      expect(said).toContain("Saved.");
      expect(said).toMatch(/if the fact changed/i);
      expect(said).toContain(OTHER);
    }
  });

  it("following either advice ends in the same file, whichever tool saved the line", async () => {
    const ends: string[] = [];
    for (const [first, then] of [["append", "supersede"], ["append", "replaces"], ["save", "replaces"]]) {
      await start(SEED);
      if (first === "append") {
        const advice = ((await call("memory_append", { path: SHOP, lines: [`[stated] ${NEW}`] })).data as { possible_updates: Array<{ supersede_with: Record<string, string> }> }).possible_updates[0]!.supersede_with;
        if (then === "supersede") await call("memory_supersede", advice);
        else await save({ text: NEW, path: advice.path, replaces: advice.line_id, stored_line_id: advice.stored_line_id });
      } else await save((await save({ text: NEW, path: SHOP })).results[0]!.next!.find((n) => n.send.path === SHOP && n.when.includes(parseMemoryFile(SEED[SHOP]!).facts[0]!.id))!.send);
      const facts = parseMemoryFile(await text(SHOP)).facts;
      const [was, now] = [facts.filter((f) => f.text === OLD), facts.filter((f) => f.text === NEW)];
      expect([was.length, now.length]).toEqual([1, 1]);
      expect(was[0]!.supersededBy).toBe(now[0]!.id);
      ends.push(JSON.stringify([was[0]!.until, was[0]!.supersededBy, now[0]!.id, now[0]!.tag, now[0]!.until]));
    }
    expect(new Set(ends).size).toBe(1);
    // Nothing is left to say about the pair, in search or for the tidy.
    expect((await call("memory_search", { query: "pillow costs" })).text).not.toContain("similar line");
    await runTidy({ store, now: new Date("2026-12-10T03:17:00Z") });
    expect((await save({ text: NEW, path: SHOP })).results[0]).toMatchObject({ action: "needs_decision", reason: expect.stringContaining("at the top of the file") as string });
  });

  it("descriptions send one fact to memory_append and several to memory_save_session", () => {
    const about = (name: string): string => TOOLS.find((t) => t.name === name)!.description;
    expect(about("memory_append")).toContain("memory_save_session");
    expect(about("memory_save_session")).toContain("memory_append");
  });
});
