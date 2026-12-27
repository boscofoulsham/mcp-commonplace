// Identical text is one fact only in the same file, under the same heading or unindented label. Everywhere else it can be
// about somebody or something else, so a save, a tidy and a replace leave it alone unless it is named. Invented data only.
import { beforeEach, describe, expect, it } from "vitest";
import { parseMemoryFile } from "../src/core/format.ts";
import type { FactResult } from "../src/core/session/plan.ts";
import { runTidy } from "../src/core/session/tidy.ts";
import { TOOLS } from "../src/core/tools.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const TODAY = "2026-12-09";
const head = (name: string): string => `---\nname: ${name}\ndescription: About ${name}\nupdated: 2026-11-02\n---\n`;
const line = (text: string, at = "2026-11-02", more = "", tag = "stated"): string => `- [${tag}] ${text} <!-- by:x at:${at}${more} -->\n`;
const OLD = "The launch is on 3 March 2027.";
const NEW = "The launch is on 9 May 2027.";
const PATH = "areas/launches.md";

let store: InMemoryStore;
const text = async (path = PATH): Promise<string> => (await store.get(path))!.content;
const facts = async (path = PATH) => parseMemoryFile(await text(path)).facts;
const save = async (...sent: Array<Record<string, unknown>>) => {
  const ctx = { store, actor: { client: "claude", user: "alex" }, now: () => new Date(`${TODAY}T10:00:00Z`) };
  const call = (name: string, input: Record<string, unknown>) => TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  const out = await call("memory_save_session", { facts: sent.map((f) => ({ tag: "stated", ...f })) });
  const data = out.data as unknown as { save_id: string | null; commit: string | null; results: FactResult[] };
  return { ...data, first: data.results[0]!, undo: () => call("memory_undo", { save_id: data.save_id }) };
};
const tidy = () => runTidy({ store, now: new Date("2026-12-10T03:17:00Z") });
const launches = (germany: string, france: string, more = ""): string => `${head("Launches")}## Germany\n\n${germany}\n## France\n\n${france}${more}`;
const idOf = async (words: string, section?: string): Promise<string> => (await facts()).find((f) => f.text === words && (!section || f.section === section))!.id;

beforeEach(async () => {
  store = new InMemoryStore();
  await store.seed({
    [PATH]: launches(line(OLD, "2026-10-01"), line(NEW, "2026-11-01"), "\n## Notes\n\n"),
    "people/dana-wray.md": head("Dana Wray") + line("Email is the best way to reach her."),
    "people/priya-marsh.md": head("Priya Marsh") + line("Priya Marsh is a buyer."),
    "topics/email.md": head("Email") + line("The inbox is shared."),
  });
});

describe("a fact that is stored somewhere else already", () => {
  it("is added to another person's file, whatever names the sentence has", async () => {
    const said = { text: "Email is the best way to reach her.", path: "people/priya-marsh.md" };
    expect((await save(said)).first).toMatchObject({ action: "added", path: said.path });
    expect((await save(said)).first).toMatchObject({ action: "already_known", path: said.path });
    expect(await tidy()).toMatchObject({ status: "done", plan: { folded: [], decisions: [{ kind: "similar" }] } });
    for (const path of ["people/dana-wray.md", said.path]) expect((await facts(path)).find((f) => f.text === said.text)!.until).toBeUndefined();
  });

  it("asks when it is under another heading of that file, and replaces none adds it", async () => {
    const before = await text();
    const { first } = await save({ text: NEW, path: PATH });
    expect(first).toMatchObject({ action: "needs_decision", reason: expect.stringContaining('under "France"') as string });
    expect(await text()).toBe(before);
    expect((await save({ text: NEW, path: PATH, replaces: "none" })).first.action).toBe("added");
    expect((await save({ text: NEW, path: PATH })).first.action).toBe("already_known");
  });

  it("is not folded by a tidy under another heading or label, only under the same one", async () => {
    await store.seed({ [PATH]: launches(line(NEW) + line(NEW, "2026-11-03") + line("The team:") + `  ${line(NEW, "2026-11-04")}`, line(NEW, "2026-11-05"), `Spain:\n${line(NEW, "2026-11-06")}`) });
    const out = await tidy();
    if (out.status !== "done") throw new Error(out.why);
    expect(out.plan.folded).toHaveLength(1);
    expect((await facts()).filter((f) => f.until).map((f) => f.at)).toHaveLength(1);
    expect((await facts()).filter((f) => f.text === NEW && !f.until && f.section === "Germany")).toHaveLength(2);
  });
});

describe("replaces", () => {
  it("writes the new line in the old line's place and leaves the same words under another heading", async () => {
    const [old, france] = [await idOf(OLD), await idOf(NEW)];
    const sent = { text: NEW, replaces: old };
    const { first } = await save(sent);
    expect(first).toMatchObject({ action: "superseded", reason: expect.stringContaining(`${france} under "France"`) as string });
    const [was, now, other] = await facts();
    expect(was).toMatchObject({ id: old, until: TODAY, supersededBy: now!.id });
    expect(now).toMatchObject({ text: NEW, section: "Germany", at: TODAY, from: TODAY });
    expect(other!.raw).toBe(line(NEW, "2026-11-01").trim());
    expect(await save(sent)).toMatchObject({ commit: null, results: [{ action: "already_known", id: now!.id }] });
  });

  it("uses the text under the same heading", async () => {
    await store.seed({ [PATH]: launches(line(OLD) + line(NEW), line("The launch is a dinner.")) });
    expect((await save({ text: NEW, replaces: await idOf(OLD) })).first).toMatchObject({ action: "superseded", id: await idOf(NEW) });
    expect((await facts()).filter((f) => f.text === NEW)).toMatchObject([{ section: "Germany" }]);
  });

  it("moves the line named in stored_line_id, says from where, and an undo restores every byte", async () => {
    for (const eol of ["\n", "\r\n"]) {
      await store.seed({ [PATH]: launches(line(OLD), `${line("Tom runs it.")}${line(NEW, "2026-11-01")}  - in Lyon\n`, "\n## Notes\n").replace(/\n/g, eol) });
      const [before, id] = [await text(), await idOf(NEW)];
      const sent = { text: NEW, replaces: await idOf(OLD), stored_line_id: id };
      const out = await save(sent);
      expect(out.first).toMatchObject({ action: "superseded", id, reason: expect.stringContaining('Already stored under "France", and moved from there') as string });
      expect(await facts()).toMatchObject([{ text: OLD, until: TODAY, supersededBy: id }, { text: NEW, section: "Germany", at: "2026-11-01", from: TODAY }, { text: "in Lyon", section: "Germany" }, { text: "Tom runs it.", section: "France" }]);
      expect((await text()).split(eol).filter((l) => l === "  - in Lyon")).toHaveLength(1);
      expect(await save(sent)).toMatchObject({ commit: null, results: [{ action: "already_known", id }] });
      await out.undo();
      expect(await text()).toBe(before);
    }
  });

  it("asks when stored_line_id is not a current line of that file with this text", async () => {
    await store.seed({ [PATH]: launches(line(OLD) + line("Tom runs it."), line(NEW, "2026-05-01", " until:2026-06-01")) });
    const before = await text();
    for (const [id, why] of [[await idOf("Tom runs it."), "has another text"], [await idOf(NEW), "is not current"], ["Ldeadbeef", "is not in that file"]]) {
      const { first } = await save({ text: NEW, replaces: await idOf(OLD), stored_line_id: id });
      expect(first).toMatchObject({ action: "needs_decision", reason: expect.stringContaining(why!) as string });
    }
    expect(await text()).toBe(before);
  });

  it("takes the whole quoted bullet for a line named by id", async () => {
    await store.seed({ [PATH]: launches(line(OLD), `${line(NEW, "2026-11-01")}  - in Lyon\n  - at noon\n`) });
    const id = await idOf(NEW);
    const quoted = `${NEW}\n- in Lyon\n- at noon`;
    const before = await text();
    expect((await save({ text: quoted, path: PATH, stored_line_id: id, replaces: "none" })).first).toMatchObject({ action: "already_known", id, text: NEW });
    expect((await save({ text: quoted, replaces: id })).first).toMatchObject({ action: "already_known", id });
    // Not without the id, nor for other words.
    expect((await save({ text: quoted, path: PATH })).first.action).toBe("dropped");
    expect((await save({ text: `${quoted}\n- on Monday`, path: PATH, stored_line_id: id, replaces: "none" })).first.action).toBe("dropped");
    expect(await text()).toBe(before);
    expect((await save({ text: quoted, replaces: await idOf(OLD), stored_line_id: id })).first).toMatchObject({ action: "superseded", id });
  });

  it("closes a second old value against the new one under its heading, when the id names the line under another", async () => {
    await store.seed({ [PATH]: launches(line(OLD), line("The launch is on 4 March 2027.") + line("The launch is on 5 March 2027.")) });
    const id = (await save({ text: NEW, path: PATH })).first.id!;
    for (const old of [OLD, "The launch is on 4 March 2027.", "The launch is on 5 March 2027."]) {
      expect((await save({ text: NEW, replaces: await idOf(old), stored_line_id: id })).first.action).toBe("superseded");
    }
    expect((await facts()).filter((f) => !f.until).map((f) => [f.section, f.text])).toEqual([["Germany", NEW], ["France", NEW]]);
  });

  it("offers no next call for a line with the same text in another file", async () => {
    const said = { text: "Email is the best way to reach her.", path: "people/priya-marsh.md" };
    const { first } = await save(said);
    expect(first.similar!.map((l) => l.text)).toContain(said.text);
    expect((first.next ?? []).filter((n) => n.send.path === "people/dana-wray.md")).toEqual([]);
    // Nor when the text named is in two other files.
    const asked = (await save({ ...said, path: "people/tom-reed.md", replaces: said.text })).first;
    expect(asked.action).toBe("needs_decision");
    expect(asked.next!.map((n) => n.send.replaces)).toEqual(["none"]);
  });

  it("the ready call for a fact just added names it, so there is one copy", async () => {
    const said = "The launch in Germany is on 14 April 2027.";
    await store.seed({ [PATH]: launches(line("The launch in Germany is on 3 March 2027."), line("Tom runs it.")) });
    const { first } = await save({ text: said, path: PATH });
    expect(first.action).toBe("added");
    const send = first.next!.find((n) => n.send.path === PATH)!.send;
    expect(send).toMatchObject({ stored_line_id: first.id });
    expect((await save(send)).first).toMatchObject({ action: "superseded", id: first.id });
    expect((await facts()).filter((f) => f.text === said)).toMatchObject([{ section: "Germany" }]);
  });

  it("a sub-bullet moves without the paragraph of the bullet above it", async () => {
    const plan = `- [observed] The office move has a plan:\n  - [stated] ${NEW}\n    - [stated] It has 3 stages.\n`;
    const before = launches(`- [stated] Germany comes first.\n  ${line(OLD)}`, plan, "\n  Maya signed it off.\n");
    await store.seed({ [PATH]: before });
    const { first, undo } = await save({ text: NEW, replaces: await idOf(OLD), stored_line_id: await idOf(NEW) });
    expect(first, first.reason).toMatchObject({ action: "superseded" });
    const [germany, france] = (await text()).split("## France") as [string, string];
    expect(germany).toMatch(/9 May 2027[^]*It has 3 stages/);
    expect(germany).not.toContain("Maya");
    expect(france).toBe("\n\n- [observed] The office move has a plan:\n\n  Maya signed it off.\n");
    await undo();
    expect(await text()).toBe(before);
  });
});
