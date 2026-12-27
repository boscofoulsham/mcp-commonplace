// How often the line that an update makes stale is among the 3 similar lines of the new fact, in a memory of unrelated
// lines about the same few subjects. The lines are invented, and the misses are listed: a ranking by shared words cannot
// find a paraphrase with none in common.
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { SimilarLines } from "../src/core/session/similar.ts";
import { MemoryView, type StoredLine } from "../src/core/session/view.ts";

const [S, P, U, R, T, C] = ["areas/snoozly.md", "people/priya-example.md", "profile.md", "preferences.md", "areas/tideglow.md", "topics/costs.md"] as const;

/** [stored line, new fact, the stored line's file, the new fact's file] */
const PAIRS: Array<[string, string, string, string]> = [
  ["The database for Snoozly is Postgres.", "The database for Snoozly is MySQL.", S, S],
  ["Snoozly's payments go through Stripe.", "Snoozly's payments go through Paddle.", S, S],
  ["Snoozly's servers run on Fly.", "Snoozly's servers run on AWS.", S, S],
  ["Snoozly stores data in Postgres.", "Snoozly stores data in MySQL.", S, S],
  ["Snoozly deploys with GitHub Actions.", "Snoozly deploys with CircleCI.", S, S],
  ["Priya Example runs marketing at Snoozly.", "Dana Wray runs marketing at Snoozly.", P, S],
  ["The user works at Tideglow.", "The user previously worked at Tideglow.", U, U],
  ["The user prefers dark mode.", "The user strongly prefers light mode.", R, R],
  ["Snoozly costs £4 a month.", "Snoozly's price is now 5 pounds a month.", S, S],
  ["Snoozly costs £4 a month.", "Snoozly costs 5 pounds monthly.", C, S],
  ["Snoozly launches on 3 March 2027.", "Snoozly's launch moved to 14 April 2027.", S, S],
  ["Snoozly launches on 3 March 2027.", "Snoozly goes live on 14 April 2027.", S, S],
  ["Priya Example leads support.", "Priya Example has moved from support to design.", P, P],
  ["Priya Example is head of support at Snoozly.", "Dana Wray is head of support at Snoozly.", P, S],
  ["Snoozly uses Stripe.", "Snoozly uses Paddle.", S, S],
  ["The user lives in Leeds.", "The user moved to York in 2026.", U, U],
  ["The user lives in Leeds.", "The user lives in York.", U, U],
  ["Snoozly supports Android.", "Snoozly no longer supports Android.", S, S],
  ["The office is at 12 Mill Lane.", "The office moved to 4 Dock Street.", S, S],
  ["Tideglow pays invoices within 30 days.", "Tideglow now pays invoices within 60 days.", T, T],
  ["Snoozly has 40 beta testers.", "Snoozly has 55 beta testers.", S, S],
  ["Snoozly's newsletter goes out on Mondays.", "The Snoozly newsletter goes out on Thursdays.", S, S],
  ["The user drinks coffee every morning.", "The user no longer drinks coffee.", U, R],
  ["Priya Example works from Leeds on Tuesdays.", "Priya Example works from York on Tuesdays.", P, P],
  ["Tideglow's contact is Lee Marsh.", "Tideglow's new contact is Dana Wray.", T, T],
  ["Snoozly's support inbox closes at 5pm.", "The support inbox closes at 6pm.", S, S],
  ["Snoozly is written in Swift.", "Snoozly was rewritten in Kotlin.", S, S],
  ["The user wants summaries as bullet points.", "The user wants summaries as short paragraphs.", R, R],
  ["The user calls the assistant about invoices weekly.", "The user reviews invoices monthly.", U, U],
  ["Snoozly's investors get a report each quarter.", "Snoozly's investors get a report every month.", S, S],
];

const SUBJECTS: Array<[string, string]> = [["Snoozly", S], ["Tideglow", T], ["Moonmug", "areas/moonmug.md"], ["Priya Example", P], ["Dana Wray", "people/dana-wray.md"], ["Sam Okoro", "people/sam-okoro.md"], ["The user", U], ["Globex", "areas/globex.md"]];
const VERBS = ["runs", "uses", "has", "plans", "reviews", "likes", "sells", "ships", "tests", "prefers", "builds", "pays for", "supports", "hosts", "leads", "tracks"];
const OBJECTS = ["a weekly planning call", "blue packaging", "the onboarding flow", "an export to CSV", "three regional partners", "the Leeds office", "a referral scheme", "push notifications", "the returns desk", "a sleep diary", "gift cards", "the partner portal", "an annual survey", "warehouse space", "offline mode", "sound packs", "the design system", "marketing emails", "payment reminders", "support tickets", "data backups", "a beta group", "the server logs", "monthly reports", "a press kit", "customer interviews", "the brand colours", "product photos", "a family plan", "school discounts"];
const TAILS = ["in York", "for new customers", "with the design team", "since 2025", "on Fridays", "at no extra cost", "for the mobile app", "with a small budget", "in the spring", "after each release"];

const line = (path: string, text: string): StoredLine => ({ path, fact: { text }, sentence: text }) as StoredLine;

function unrelated(count: number): StoredLine[] {
  let seed = 7;
  const pick = <X>(xs: X[]): X => xs[Math.floor(((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000) * xs.length)]!;
  const out = new Map<string, StoredLine>();
  while (out.size < count) {
    const [subject, path] = pick(SUBJECTS);
    const text = `${subject} ${pick(VERBS)} ${pick(OBJECTS)} ${pick(TAILS)}.`;
    out.set(text, line(path, text));
  }
  return [...out.values()];
}

it.each([
  [60, ["Snoozly goes live on 14 April 2027.", "Snoozly was rewritten in Kotlin."]],
  [470, ["Snoozly costs 5 pounds monthly.", "Snoozly goes live on 14 April 2027.", "The user moved to York in 2026.", "The office moved to 4 Dock Street.", "Snoozly was rewritten in Kotlin."]],
])("finds the stale line of 30 updates among %i others, but for a few", (count, expected) => {
  const index = new SimilarLines([...unrelated(count), ...PAIRS.map(([stored, , path]) => line(path, stored))]);
  const missed = PAIRS.filter(([stored, fresh, path, to]) => !index.closest(fresh, to, 3).some((l) => l.fact.text === stored && l.path === path)).map(([, fresh]) => fresh);
  expect(missed).toEqual(expected);
});

/** Facts about things the memory does not know. They share only everyday words with it: a month, "own", "open", "the user". */
const NEW_THINGS = [
  "The Heron kiosk opens on 3 March 2027.",
  "Priya Vale owns the Heron kiosk.",
  "The Lanternfish quiz night starts at 7pm on Thursdays.",
  "Otto Brannigan repairs the church organ in May.",
  "The allotment on Fennel Street has nine raised beds.",
  "The Marrowby ferry runs every 40 minutes in summer.",
  "Ines Calloway teaches pottery on Saturday mornings.",
  "The Quillon choir needs two more tenors by April.",
  "The old tractor needs a new battery before the winter.",
  "Bramblewick library closes at 6pm on Fridays.",
  "The user wants to build a cedar canoe next summer.",
  "The user's cousin Hal Dorrington opens a bakery in June.",
  "The Tarn hut sleeps twelve people and has no electricity.",
  "The Peverell clock tower was built in 1874.",
  "Greta Lindqvane owns three alpacas.",
  "The Osprey regatta moved to the second weekend of September.",
  "The beekeeping course costs 85 pounds and runs for six weeks.",
  "Wexcombe market has a new cheese stall.",
  "The film club will show a silent comedy on 12 January 2027.",
  "Corwin Marchbanks is the new caretaker of the village hall.",
  "The greenhouse heater uses about four litres of paraffin a week.",
  "The Skerry lighthouse is open to visitors on Sundays.",
  "The user is learning to play the concertina.",
  "The Dunmarrow bridge will be closed for repairs until May 2027.",
  "The puppet theatre has a budget of 2,000 pounds for new costumes.",
  "The Ashgrove chess team plays its first match on 9 February 2027.",
  "Nell Harkaway sells second-hand sewing machines.",
  "The plan is to paint the boathouse green before Easter.",
  "The orchard gives about 300 kilos of plums a year.",
  "The Pike Lane car park is free after 6pm.",
];

const corpus = async (): Promise<StoredLine[]> =>
  [...new MemoryView((await snapshotFromDir(fileURLToPath(new URL("../bench/corpus", import.meta.url)))).files, "2026-12-26").all()].filter((l) => l.open);

it("shows next to nothing for a fact about a new thing", async () => {
  const index = new SimilarLines(await corpus());
  const shown = NEW_THINGS.flatMap((t) => index.closest(t, "areas/new-thing.md", 3).map((l) => `${t} ${l.fact.text}`));
  // Two lines about another budget, one of them of the same 2,000 pounds. It was 89 lines for these 30 facts without a floor.
  expect(shown.length).toBeLessThanOrEqual(2);
});

it("finds the stale line of 28 of the 30 updates among the lines of the practice memory", async () => {
  const lines = await corpus();
  const missed = PAIRS.filter(([stored, fresh, path, to]) => !new SimilarLines([...lines, line(path, stored)]).closest(fresh, to, 3).some((l) => l.fact.text === stored)).map(([, fresh]) => fresh);
  expect(missed).toEqual(["The office moved to 4 Dock Street.", "Snoozly was rewritten in Kotlin."]);
});

it("asks more of a line in another file than of one in the fact's own file", () => {
  const index = new SimilarLines([...unrelated(200), line("topics/rooms.md", "The office has 12 desks.")]);
  const near = "The office has a small kitchen with a window and a blue door.";
  expect(index.closest(near, "topics/rooms.md", 3).map((l) => l.path)).toContain("topics/rooms.md");
  expect(index.closest(near, "topics/kitchen.md", 3).map((l) => l.path)).not.toContain("topics/rooms.md");
});
