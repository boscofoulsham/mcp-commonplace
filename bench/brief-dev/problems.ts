// Cases for the content of a brief, each built to reproduce one problem seen on a real memory: the user's rules
// losing out, old log lines shown as current, plans whose day has passed, very long lines, small budgets, the
// answer carrying its content twice, and contact lines that take the place of lines the task needs. Everything here is invented.
// node bench/brief-dev/run.ts --problems
import { TOOLS } from "../../src/core/tools.ts";
import type { ToolContext } from "../../src/core/types.ts";
import { runTool } from "../../src/mcp/register.ts";
import { InMemoryStore } from "../../src/store/memory.ts";

/** The day after a holiday, so that plans for earlier in the month are over. */
export const PROBLEMS_NOW = new Date("2026-12-26T18:00:00Z");

/** What a client gets back, in both forms, and what each costs. */
export interface Answer {
  /** The text block: all that some clients show. */
  text: string;
  /** structuredContent as JSON: all that other clients show. */
  json: string;
  tokens: number;
  max: number;
}

export interface Check {
  what: string;
  ok: (a: Answer) => boolean;
}

export interface Case {
  id: string;
  problem: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  files: Record<string, string>;
  input: { task: string; also?: string[]; max_tokens?: number; project?: string };
  checks: Check[];
}

export const PROBLEMS: Record<Case["problem"], string> = {
  1: "the user's own rules lose out",
  2: "old log lines instead of the newest",
  3: "nothing to compare the dates in a line with",
  4: "very long lines take the budget",
  5: "a small budget returns no rule and no fact",
  6: "the content is sent twice, and tokens counts one copy",
  7: "contact lines before what the task needs, or text that is altered",
};

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const leftOutAt = (text: string): number => {
  const i = text.indexOf("\n## Left out");
  return i < 0 ? text.length : i;
};
const shownPart = (text: string): string => text.slice(0, leftOutAt(text));

/** The line that shows this text, or undefined. */
function lineWith(text: string, part: string): string | undefined {
  return shownPart(text).split("\n").find((l) => l.includes(part));
}

function named(text: string, path: string, line: number): boolean {
  return text
    .slice(leftOutAt(text))
    .split("\n")
    .flatMap((l) => l.replace(/^- /, "").split(/; |: (?=[\w/.-]+\.md)/))
    .some((l) => {
      const m = l.startsWith(`${path}:`) ? /^[\d,-]+/.exec(l.slice(path.length + 1)) : null;
      return !!m && m[0].split(",").some((r) => {
        const [from, to] = r.split("-").map(Number);
        return line >= from! && line <= (to ?? from!);
      });
    });
}

const shows = (...parts: string[]): Check => ({ what: `shows ${parts.map((p) => `"${p}"`).join(", ")}`, ok: (a) => parts.every((p) => lineWith(a.text, p) !== undefined) });
const count = (text: string, path: string): number => shownPart(text).split("\n").filter((l) => l.startsWith("- ") && l.includes(`[${path}:`)).length;
const showsFrom = (path: string, n: number): Check => ({ what: `shows ${n} or more lines of ${path}`, ok: (a) => count(a.text, path) >= n });
const before = (first: string, second: string): Check => ({
  what: `"${first}" stands before "${second}", if that is shown`,
  ok: (a) => {
    const t = shownPart(a.text);
    return t.includes(first) && (!t.includes(second) || t.indexOf(first) < t.indexOf(second));
  },
});
/** The brief judges no date. It gives the reader what is needed to: today with its weekday, a word of warning, and when the line was recorded. */
const comparable = (files: Record<string, string>, ...parts: string[]): Check[] => [
  { what: "says which day it is, once, and that a line may name a day that is over", ok: (a) => a.text.split("Today is Saturday 2026-12-26 (UTC)").length === 2 && /already past/.test(a.text.split("\n## ")[0]!) },
  ...parts.map((part) => ({
    what: `shows with the day it was recorded, and no verdict: "${part}"`,
    ok: (a: Answer) => {
      const recorded = / at:(\S+)/.exec(Object.values(files).flatMap((f) => f.split("\n")).find((l) => l.includes(part)) ?? "")?.[1];
      const line = lineWith(a.text, part) ?? "";
      return recorded !== undefined && line.includes(`stated ${recorded}`) && !/passed/.test(line);
    },
  })),
];
/** Every line of a file is shown as it was written. */
const unaltered = (files: Record<string, string>): Check => ({
  what: "alters no text",
  ok: (a) =>
    shownPart(a.text).split("\n").every((l) => {
      const m = /^- (.*) \[([\w/.-]+\.md):(\d+)[^\]]*\]$/.exec(l);
      return !m || files[m[2]!]!.split("\n")[Number(m[3]) - 1]!.includes(m[1]!);
    }),
});
/** Lines of one file that start with a day and a time never stand below an older one of the same file, in any section. */
const newestFirst: Check = {
  what: "puts no line of a log above a newer one",
  ok: (a) => {
    const last = new Map<string, string>();
    return shownPart(a.text).split("\n").every((l) => {
      const m = /^- (20\d{2}-\d{2}-\d{2} \d{2}:\d{2}) .* \[([\w/.-]+\.md):\d+[^\]]*\]$/.exec(l);
      if (!m) return true;
      const above = last.get(m[2]!);
      last.set(m[2]!, m[1]!);
      return above === undefined || above >= m[1]!;
    });
  },
};
const noLatest: Check = { what: "puts no log above the other facts", ok: (a) => !a.text.includes("## Latest in") };
const latestIn = (path: string): Check => ({ what: `names the log it quotes: ${path}`, ok: (a) => a.text.split("## Latest in ").length === 2 && a.text.includes(`## Latest in ${path}\n`) });
const withinBudget: Check = { what: "tokens is the size of what is sent, and within max_tokens", ok: (a) => Math.ceil(Math.max(a.json.length, a.text.length) / 4) <= a.tokens && a.tokens <= a.max };
/** Every bullet of the file is shown, or named under Left out. */
const accounts = (files: Record<string, string>, path: string): Check => ({
  what: `shows or names every line of ${path}`,
  ok: (a) => files[path]!.split("\n").every((l, i) => !l.startsWith("- ") || shownPart(a.text).includes(`[${path}:${i + 1}`) || named(a.text, path, i + 1)),
});

// ---------------------------------------------------------------------------
// Invented memories
// ---------------------------------------------------------------------------

const said = (text: string, at = "2026-11-10", extra = ""): string => `- [stated] ${text} <!-- by:a at:${at}${extra ? ` ${extra}` : ""} -->`;
const saw = (text: string, at: string): string => `- [observed] ${text} <!-- by:a at:${at} -->`;
const file = (name: string, description: string, lines: string[], more = ""): string => `---\nname: ${name}\ndescription: ${description}\nupdated: 2026-12-26\n${more}---\n${lines.join("\n")}\n`;

const WANDER = "It came up in a long talk about how the week went, who was in, what each of us thought of it, and what we would do the next time, and none of us wants to go through all of that again without having it written down somewhere";

/** Long notes that share words with every task, as an older memory has them: without these every line fits. */
const diary = (words: string[], n: number, by: string): string[] =>
  Array.from({ length: n }, (_, i) => {
    const [a, b, c] = [words[i % words.length]!, words[(i * 3 + 1) % words.length]!, words[(i * 7 + 2) % words.length]!];
    return saw(`Note ${i + 1}: ${by} went over the ${a} and the ${b} again, and wrote down that the ${c} had to be looked at with the people involved before anything else was changed; the outcome of round ${i + 1} was put in the folder for the ${a}.`, `2026-${String(4 + (i % 7)).padStart(2, "0")}-0${(i % 9) + 1}`);
  });

/** 28 lines, 30 to 900 characters, in the order a year of use leaves them. */
const TESSA_PREFERENCES = [
  "Prefers short answers.",
  "Likes numbers in tables when there are more than three of them.",
  `Meeting notes must have a list of who does what by when at the top, then the decisions, then the rest. ${WANDER}. ${WANDER}.`,
  "Dates are always written day first, with the month as a word.",
  "Never schedule anything before 09:30 on a Monday, because the kiln is unloaded then.",
  "Research must always name its sources, with a link that opens.",
  `Every spreadsheet should keep raw data on one sheet and the workings on another. ${WANDER}.`,
  "Never use stock photos of people.",
  "Never send a message, email or post without Tessa's approval of the final text.",
  "Prices always include VAT unless the reader is a trade customer.",
  "If something is broken and the fix is clear, fix it yourself and say what you did.",
  "Shipping code: deploy without asking once the tests pass, then say what went live.",
  "Before writing anything in Tessa's name, read topics/tessa-voice.md and write the way it describes.",
  "Always round quotes up to the next five pounds.",
  "Give one recommendation, not a list of options.",
  "Use metric units; clay is always given in kilograms.",
  `Whenever a supplier sends a new price list, always compare it with the last one line by line and show what went up. ${WANDER}. ${WANDER}. ${WANDER}.`,
  "No music in videos.",
  "Files never get names with spaces.",
  "Never book travel that needs a change of train at a small station after dark.",
  "Shows the total before the breakdown.",
  "Never ask the same question twice; look in memory first.",
  "Tea breaks are at 11 and 15.",
  "Invoices must go out on the last working day of the month.",
  "Always keep a copy of anything that is about to be deleted.",
  "Purchases over £150 always need her say-so.",
  "Never argue with a customer review in public.",
  "Weekend work is fine when it is quiet, but never expect a reply.",
];

const GLAZE_LOG = [
  "09:05 Started on the new shop; the old one still takes orders.",
  "09:20 Copied 212 products across; 14 have no picture.",
  "09:40 Checkout is broken: the card form does not load.",
  "10:00 Found the cause: the card key was from the test account.",
  "10:15 Card form loads; paying still fails for two of five test cards.",
  "10:30 Delivery prices are missing for the islands.",
  "10:50 Waiting for the courier's price list.",
  "11:05 The price list arrived; entered zones 1 to 4.",
  "11:30 The product search returns nothing for words with accents.",
  "11:45 Search fixed for accents.",
  "12:10 Emails to customers go to the junk folder.",
  "12:30 Mail records set; junk problem seems gone.",
  "13:15 Pictures added for 9 of the 14 products.",
  "13:40 Checkout passes with all five test cards.",
  "14:00 The basket forgets items after an hour.",
  "14:20 Basket fixed: it keeps items for 30 days.",
  "14:45 Tax is wrong on gift cards.",
  "15:05 Tax on gift cards fixed.",
  "15:30 Speed: the front page takes 4 seconds on a phone.",
  "15:50 Front page down to 1.4 seconds.",
  "16:10 Old addresses now lead to the new pages, 212 of 212.",
  "16:40 The new shop is live on the main address.",
  "16:55 Unfinished: 5 products still have no picture, and the returns page is empty.",
  "17:10 Next: write the returns page, then switch off the old shop on 2 January 2027.",
];

/** A second project, whose own file holds rules that speak to agents. */
const STALL_RULES = [said("Agents must never change the stall rota without asking Bram first."), said("Agents should always print price cards in two sizes for the winter market stall."), said("The stall is open Thursday to Saturday.")];

const TESSA: Record<string, string> = {
  "profile.md": file("Tessa Marlowe", "Who Tessa is", [said("Tessa Marlowe runs Marlowe Pots, a pottery studio with a shop, in Ludlow."), said("She works with her brother Bram, who looks after the market stall."), said("Reach her on +44 7700 900417 or tessa@marlowepots.example.")]),
  "preferences.md": file("Preferences", "How Tessa wants work done", TESSA_PREFERENCES.map((t, i) => said(t, `2026-${String(3 + (i % 8)).padStart(2, "0")}-12`))),
  "topics/tessa-voice.md": file("Tessa voice", "How Tessa writes", [said("Tessa writes in short, warm sentences and signs off with Tess."), said("She never writes 'I hope this finds you well'."), said("With suppliers she is friendly and direct, and asks one clear question.")]),
  "projects/glaze-shop/profile.md": file("Glaze shop", "The new online shop", [said("The glaze shop is the new online shop of Marlowe Pots."), said("Bram pays for the hosting.")], "aliases: [new shop]\n"),
  "projects/glaze-shop/topics/progress.md": file("Glaze shop progress", "What was done on the new shop", GLAZE_LOG.map((t) => saw(`2026-12-26 ${t}`, "2026-12-26"))),
  "projects/winter-market/profile.md": file("Winter market", "The market stall in December", STALL_RULES),
  "people/otto-krell.md": file("Otto Krell", "Clay supplier", [said("Otto Krell sells us the white clay and the porcelain."), said("Otto wants orders by Wednesday for delivery on Friday."), said("Otto's mobile is 07700 900832 and his email is otto@krellclay.example."), said("His last delivery was two bags short.", "2026-12-20")]),
  "people/ines-duarte.md": file("Ines Duarte", "Friend and former studio partner", [said("Ines Duarte turns 40 on 30 December 2026."), said("Ines loves mountain walks and bad puns.")]),
  "areas/calendar.md": file("Calendar", "Dates and plans", [
    said("Workshop for beginners on 12 September 2026, 8 places.", "2026-08-02"),
    said("Studio open evening planned for 12 December 2026.", "2026-11-20"),
    said("Plan for September: repaint the kiln room.", "2026-07-15"),
    said("Glaze course with Ines, 14 to 16 December.", "2026-12-01"),
    said("Stocktake on 29 December 2026.", "2026-12-10"),
    said("The studio was opened by the mayor on 4 May 2019.", "2026-06-01"),
    said("Kiln service on 11 December 2026, and again on 15 January 2027.", "2026-11-02"),
    said("Yoga every Tuesday from 1 September 2026.", "2026-08-20"),
    said("Dentist some time after New Year.", "2026-12-18"),
  ]),
  "areas/diary.md": file("Diary", "What happened when", diary("search box,podcast microphone,delivery,birthday message,market stall,shop checkout,week plan,price list,kiln room,clay order,glaze course,studio boiler".split(","), 60, "Tessa")),
  "areas/studio.md": file("Studio", "The studio itself", [said("The studio has two kilns, a big one and a test kiln."), said("The plumber is Pat Rowe, 01584 496 0142, who knows the old boiler."), said("Rent is £640 a month."), said("The studio door code changes in spring.")]),
};

/** A second memory: no metadata on the older half, day-first dates, a log with the newest line on top, and longer lines. */
const ivoLog = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => {
    const day = 24 - Math.floor(i / 2);
    const what = ["Route sheet checked", "Hotel list checked", "Van booking checked", "Rider list checked"][i % 4]!;
    return `- [observed] ${day} Dec 2026 ${i % 2 === 0 ? "17:30" : "08:10"}: ${what}, step ${n - i}. The numbers were compared with the sheet the guides use, and the difference was written next to each stop so that nobody has to look for it again.`;
  });

const IVO_PREFERENCES = [
  "Always answer in English, even when he writes in German.",
  `Every route needs a wet-weather version. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}.`,
  "Never promise a rider a room of their own.",
  "Distances must be in kilometres, climbs in metres.",
  "Do small jobs right away, without a plan.",
  "Nothing goes out under his name until he has seen it.",
  "Never share one rider's health notes with another rider.",
  "For letters and messages, topics/how-ivo-writes.md shows his way of writing.",
  `Whenever a hotel cancels, always look for one within 5 km first. ${WANDER}. ${WANDER}.`,
  "Tests before every release.",
  "Keep a list of open questions, never bury them in text.",
  "Quotes for groups always leave out the ferry.",
  "Backups must be made every Friday.",
  "Never plan more than 95 km on a first day.",
  "Prefers maps to descriptions.",
  "He decides on prices himself.",
  "Never use exclamation marks.",
  "Always say which tyres a route needs.",
  "Bookings stay refundable until March.",
  "Avoid main roads, even when that adds 10 km.",
  "Always give the elevation profile as a picture.",
  "Avoid calling hotels at lunch time.",
  "Reports go in one page.",
  "Never mix up the northern and the southern loop.",
  "Always check the ferry times on the day itself.",
  "Coffee stops are sacred.",
];

const IVO: Record<string, string> = {
  "profile.md": file("Ivo Brandt", "Who Ivo is", ["- Ivo Brandt runs Brandt Tours, cycling holidays in the Eifel.", "- His partner is Mirja."]),
  "preferences.md": file("Preferences", "How Ivo wants work done", IVO_PREFERENCES.map((t) => `- ${t}`)),
  "topics/how-ivo-writes.md": file("How Ivo writes", "Voice notes", ["- Ivo opens with the news and closes with a question.", "- He says 'cheers', never 'kind regards'."]),
  "areas/spring-tour.md": file("Spring tour", "Log of the spring tour", ["- [observed] 24 Dec 2026 19:00: Live: booking page is open, 6 riders in.", "- [observed] 24 Dec 2026 18:40: Open: hotel for night 4 is not booked, and the van still needs a driver.", ...ivoLog(28)]),
  "areas/notes.md": file("Notes", "What happened when", diary("hotel rooms,night 4,birthday card,route,guests,spring tour,van driver,ferry,week ahead,rental bikes,website photo,price for groups".split(","), 60, "Ivo")),
  "areas/website.md": file("Website", "The Brandt Tours website", [said("Agents must always ask before they change the website colours."), said("Agents must never edit the photo pages of the website."), said("The website runs on a small server in Trier.")]),
  "people/mirja-holt.md": file("Mirja Holt", "Ivo's partner", ["- Mirja's birthday is on 28 December.", "- Mirja collects old maps."]),
  "people/lars-penning.md": file("Lars Penning", "Runs the hotel in Monschau", ["- Lars Penning runs the hotel in Monschau where the spring tour sleeps on night 2.", "- Lars can be reached at +49 1555 0112233 or lars@hotel-penning.example.", "- Lars gives groups of eight or more 12% off."]),
  "areas/plans.md": file("Plans", "Plans for the weeks ahead", [
    said("Visit the bike fair in Cologne on 5 December.", "2026-11-12"),
    said("Early December: service all rental bikes.", "2026-11-01"),
    said("Meet Lars on 2026-12-18 to agree the room prices.", "2026-12-02"),
    said("Meet Mirja's parents on 27 December.", "2026-12-05"),
    said("By the end of November 2026: renew the insurance.", "2026-10-05"),
    said("In March we may add a second van.", "2026-11-30"),
    said("The offer from the bike shop is open until 20 December 2026.", "2026-12-04"),
    said("Tyres were changed on 3 October 2026.", "2026-10-04"),
  ]),
};

/** A third memory, written after the brief was changed for the two above, and run without changing it again. */
const nadiaSteps = [
  "Asked three printers for a price.", "Printer one wants 14 days.", "Printer two is cheapest, 380 pounds for 500 copies.", "The cover file is in the wrong colours.", "Cover file fixed.",
  "Page 12 has the old recipe for plum cake.", "Page 12 replaced.", "The index is missing.", "Index made, 4 pages.", "Proof ordered from printer two.", "Proof arrived; the green is too dark.",
  "Second proof ordered with a lighter green.", "Second proof is good.", "500 copies ordered, to arrive on 8 January 2027.", "Still to do: find a room for the launch, and send the list of shops to the printer.",
];
const NADIA_PREFERENCES = [
  "## How to talk to me", "Plain words.", "Never say sorry more than once.", `When a plan changes, always explain what changed, why, and what it means for the days after it. ${WANDER}. ${WANDER}.`, "One question at a time.",
  "## Work", "Recipes always give grams first.", "Go ahead with bookings under 50 pounds.", "Nothing is published before Femi has tasted it.", "No calls on Wednesdays.", "Photos must show the real dish.", `For each event, always write a full list of what to bring. ${WANDER}. ${WANDER}. ${WANDER}.`,
  "Always test a recipe twice.", "Keep receipts for everything.", "Kitchen hire must be booked 14 days ahead.", "Leave the ovens to Femi.",
  "## Writing", "In my name, write as topics/nadia-tone.md says.", "Titles never end with a full stop.", "Use the Oxford comma.", "Captions stay under 20 words.", "Always credit the farm.",
];
const NADIA: Record<string, string> = {
  "profile.md": file("Nadia Okoro", "Who Nadia is", [said("Nadia Okoro writes cookbooks and runs supper clubs in Bath."), said("Her number is 07700 900611.")]),
  "preferences.md": file("Preferences", "How Nadia likes things", NADIA_PREFERENCES.map((t) => (t.startsWith("#") ? t : said(t, "2026-06-20")))),
  "topics/nadia-tone.md": file("Nadia tone", "How Nadia sounds", [said("Nadia writes the way she talks, with a joke in the second line.")]),
  "projects/plum-book/profile.md": file("Plum book", "The new cookbook", [said("The plum book is a cookbook with 60 recipes.")]),
  // No day in front of the lines: the name of the file says it is a log.
  "projects/plum-book/topics/print-log.md": file("Print log", "Getting the plum book printed", nadiaSteps.map((t, i) => saw(t, `2026-12-${String(5 + i).padStart(2, "0")}`))),
  "projects/supper-club/preferences.md": file("Supper club preferences", "Rules for the supper club", [said("Agents must always ask Femi before they change a menu."), said("Never seat more than 24 guests.")]),
  "people/femi-adler.md": file("Femi Adler", "Cook", [said("Femi Adler cooks at the supper clubs."), said("Femi's sister Lola has a baby since 20 December 2026.", "2026-12-21"), said("Femi is away from 10 to 18 December 2026.", "2026-11-28"), said("Femi: 07700 900745, femi@adler.example.")]),
  "areas/events.md": file("Events", "Supper clubs", [said("Supper club at the mill on 5 December 2026, 22 guests.", "2026-11-03"), said("Supper club at the barn on 23 January 2027.", "2026-12-10"), said("Book the barn kitchen by mid December.", "2026-11-20"), said("The mill has parking for ten cars.")]),
  "areas/kitchen-notes.md": file("Kitchen notes", "Old notes", diary("plum cake,guests,menu,barn kitchen,printer,cover,shops,launch room,recipe photo,supper club".split(","), 50, "Nadia")),
};

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

/** Numbers and addresses that are no contact details, or are the very thing a form asks for. */
const APPLY: Record<string, string> = {
  ...TESSA,
  "areas/grant.md": file("Studio grant", "The grant application", [said("The grant application for the studio asks for a phone number, an email address and the company number."), said("Company number 07123456, registered in Ludlow.")]),
  "topics/pattern-library.md": file("Pattern library", "Code for the glaze patterns", [said("The build of the pattern library needs kilnpack@4.171.0; newer versions break it."), said("Clone the pattern library from git@code.example:pots/patterns.git."), said("Publish with ssh deploy@build.pots.example, then check the page.")]),
};
/** Two logs that share words with each other, and with tasks that are about neither. */
const steps = (what: string, day: number): string[] => Array.from({ length: 9 }, (_, i) => saw(`2026-12-${String(day + i).padStart(2, "0")} 09:00 ${what} step ${i + 1} is done.`, `2026-12-${String(day + i).padStart(2, "0")}`));
const TWO_LOGS: Record<string, string> = {
  ...TESSA,
  "areas/kiln-build.md": file("Kiln build", "Log of the new kiln", steps("Kiln", 1)),
  "areas/shed-build.md": file("Shed build", "Log of the new shed", [...steps("Shed", 12), saw("2026-12-22 19:00 Friends came to see the shed on Saturday, and dinner was late.", "2026-12-22")]),
};
/** Logs whose names carry more than what they are about, and one with an everyday name. */
const entries = (what: string, n = 14): string[] => Array.from({ length: n }, (_, i) => saw(`2026-12-${String(6 + i).padStart(2, "0")} 1${i % 9}:30 ${what} entry ${i + 1}: ${i === n - 1 ? "stopped, the plan is off" : `went as planned, and the ${["paint", "rope", "timber", "list"][i % 4]} was ordered`}.`, `2026-12-${String(6 + i).padStart(2, "0")}`));
const ODD_LOGS: Record<string, string> = {
  ...TESSA,
  "areas/canoe-trip-progress-2026.md": file("Canoe trip progress 2026", "Notes on the way", entries("Canoe")),
  "projects/garden-wall-2026/topics/december-journal.md": file("December journal", "Day by day", entries("Brick")),
  "areas/boat-shop-log.md": file("Boat shop log", "The boat shop", entries("Boat", 10)),
  "areas/boat-shop-paint-log.md": file("Boat shop paint log", "Painting", entries("Hull", 12)),
  "areas/boat-shop-paint-log-2.md": file("Boat shop paint log 2", "Painting", entries("Deck", 13)),
  "projects/garden-wall-2026/topics/plan.md": file("Garden wall 2026", "Day by day", entries("Mortar", 9)),
  "projects/garden-wall-2026/topics/progress-gate.md": file("Progress gate", "Day by day", entries("Hinge", 11)),
  "areas/app.md": file("App", "The app", [...entries("App").slice(0, 5), said("2026-12-10 23:10 Agents must never touch the sign-in page of the app.", "2026-12-10"), ...entries("App").slice(5)]),
  "areas/barn-roof-log.md": file("Barn roof log", "The barn roof", [...entries("Roof", 13), saw(`2026-12-24 12:00 Roof entry 14: ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}.`, "2026-12-24")]),
};

const APPROVAL = "without Tessa's approval";
const FIX = "fix it yourself";
const DEPLOY = "deploy without asking";
const VOICE = "read topics/tessa-voice.md";
const STALL = "Agents must never change the stall rota";
const lineOf = (files: Record<string, string>, path: string, part: string): number => files[path]!.split("\n").findIndex((l) => l.includes(part)) + 1;
const namesLine = (files: Record<string, string>, path: string, part: string): Check => {
  const line = lineOf(files, path, part);
  return { what: `shows, or names under Left out, ${path}:${line}`, ok: (a) => shownPart(a.text).includes(`[${path}:${line}`) || named(a.text, path, line) };
};

const LONG_FACTS: Record<string, string> = {
  ...TESSA,
  "areas/kiln-room.md": file("Kiln room", "The kiln room refit", [
    said(`The kiln room refit was discussed with the builder. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}.`),
    said(`The kiln room refit has a history. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}.`),
    ...["The kiln room refit costs £8,200.", "The refit starts on 11 January 2027.", "The builder is Nell Astbury.", "The refit needs the big kiln switched off for nine days.", "The new floor of the kiln room is steel.", "The kiln room refit is paid from the savings account."].map((t) => said(t)),
  ]),
};
const LONG_RULES: Record<string, string> = { ...IVO, "preferences.md": file("Preferences", "How Ivo wants work done", [...IVO_PREFERENCES.map((t) => `- ${t}`), `- Never ride a route for the first time with guests. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}. ${WANDER}.`]) };

/** A long line may be shown, but not while shorter lines of the same file are left out for it. */
const longLast = (files: Record<string, string>, path: string): Check => ({
  what: `lines over 500 characters take at most a tenth of the brief while shorter lines of ${path} are left out`,
  ok: (a) => {
    const lines = shownPart(a.text).split("\n").filter((l) => l.includes(`[${path}:`));
    const long = lines.filter((l) => l.length > 500).reduce((n, l) => n + l.length, 0);
    const short = files[path]!.split("\n").filter((l) => l.startsWith("- ") && l.length <= 500).length;
    return long <= a.max * 0.4 || lines.filter((l) => l.length <= 500).length === short;
  },
});

const oneCopy = (part: string): Check[] => [
  { what: "says that the empty lists were not sent", ok: (a) => a.json.includes('"lists_included":false') },
  { what: `the structured form holds "${part}" once`, ok: (a) => a.json.split(part).length === 2 },
  { what: `the text form holds "${part}" once`, ok: (a) => a.text.split(part).length === 2 },
  withinBudget,
];

export const CASES: Case[] = [
  // 1. Rules
  { id: "rules-fix-a-bug", problem: 1, files: TESSA, input: { task: "The search box on the glaze shop is broken, sort it" }, checks: [shows(APPROVAL, FIX, DEPLOY), showsFrom("preferences.md", 14), before(APPROVAL, STALL)] },
  { id: "rules-unrelated-task", problem: 1, files: TESSA, input: { task: "Find a good podcast microphone" }, checks: [shows(APPROVAL, FIX, DEPLOY), showsFrom("preferences.md", 14), before(APPROVAL, STALL)] },
  { id: "rules-reply-to-supplier", problem: 1, files: TESSA, input: { task: "Reply to Otto about the short delivery" }, checks: [shows(VOICE, APPROVAL), shows("two bags short"), before(VOICE, STALL)] },
  { id: "rules-birthday-message", problem: 1, files: TESSA, input: { task: "Birthday message for Ines" }, checks: [shows(VOICE, APPROVAL), shows("30 December 2026"), before(VOICE, STALL)] },
  { id: "rules-voice-of-second-user", problem: 1, files: IVO, input: { task: "Write a card for Mirja's birthday" }, checks: [shows("how-ivo-writes.md shows", "until he has seen it"), shows("old maps"), before("until he has seen it", "Agents must always ask")] },
  { id: "rules-other-area-steps-back", problem: 1, files: IVO, input: { task: "Which hotel is best for night 4?" }, checks: [showsFrom("preferences.md", 14), before("Do small jobs right away", "Agents must never edit the photo pages")] },
  { id: "rules-of-the-project-itself", problem: 1, files: TESSA, input: { task: "Plan the winter market stall rota for next week" }, checks: [shows(STALL, APPROVAL), before(APPROVAL, STALL)] },

  // 2. Logs
  { id: "log-same-day", problem: 2, files: TESSA, input: { task: "Continue the glaze shop and tell me what is left" }, checks: [newestFirst, latestIn("projects/glaze-shop/topics/progress.md"), shows("The new shop is live", "Unfinished: 5 products", "Next: write the returns page"), before("Next: write the returns page", "Checkout is broken"), accounts(TESSA, "projects/glaze-shop/topics/progress.md")] },
  { id: "log-by-project-input", problem: 2, files: TESSA, input: { task: "What is left to do?", project: "glaze-shop" }, checks: [newestFirst, latestIn("projects/glaze-shop/topics/progress.md"), shows("The new shop is live", "Unfinished: 5 products", "Next: write the returns page"), accounts(TESSA, "projects/glaze-shop/topics/progress.md")] },
  { id: "log-misleading-old-words", problem: 2, files: TESSA, input: { task: "Is the checkout of the new shop still broken? Carry on with the shop" }, checks: [newestFirst, shows("Checkout passes with all five", "Unfinished: 5 products"), before("Unfinished: 5 products", "Checkout is broken"), accounts(TESSA, "projects/glaze-shop/topics/progress.md")] },
  { id: "log-newest-on-top", problem: 2, files: IVO, input: { task: "Continue the spring tour and tell me what is left" }, checks: [shows("booking page is open", "night 4 is not booked"), before("night 4 is not booked", "step 2."), accounts(IVO, "areas/spring-tour.md")] },
  { id: "log-newest-on-top-small", problem: 2, files: IVO, input: { task: "Where are we with the spring tour?", max_tokens: 1000 }, checks: [newestFirst, shows("booking page is open", "night 4 is not booked"), accounts(IVO, "areas/spring-tour.md")] },
  { id: "log-named-of-two", problem: 2, files: TWO_LOGS, input: { task: "Continue the kiln build" }, checks: [newestFirst, latestIn("areas/kiln-build.md"), shows("Kiln step 9"), before("Kiln step 9", "Shed step 9"), accounts(TWO_LOGS, "areas/kiln-build.md")] },
  { id: "log-named-in-also", problem: 2, files: TWO_LOGS, input: { task: "Where did we stop?", also: ["shed build"] }, checks: [newestFirst, latestIn("areas/shed-build.md"), before("dinner was late", "Shed step 9")] },
  // The name on the file is not what the task says: its newest line is there all the same.
  { id: "log-name-with-suffix", problem: 2, files: ODD_LOGS, input: { task: "Continue the canoe trip" }, checks: [latestIn("areas/canoe-trip-progress-2026.md"), shows("Canoe entry 14"), newestFirst] },
  { id: "log-name-in-other-order", problem: 2, files: ODD_LOGS, input: { task: "How far is the trip with the canoes?" }, checks: [latestIn("areas/canoe-trip-progress-2026.md"), shows("Canoe entry 14"), newestFirst] },
  { id: "log-one-word-of-name", problem: 2, files: ODD_LOGS, input: { task: "Anything new about the canoe?", max_tokens: 500 }, checks: [shows("Canoe entry 14"), newestFirst, withinBudget] },
  { id: "log-of-project-with-other-words", problem: 2, files: ODD_LOGS, input: { task: "Continue the garden wall", max_tokens: 500 }, checks: [latestIn("projects/garden-wall-2026/topics/plan.md"), shows("Mortar entry 9"), newestFirst, withinBudget] },
  { id: "log-repo", problem: 2, files: ODD_LOGS, input: { task: "Continue the bricks", project: "garden wall" }, checks: [latestIn("projects/garden-wall-2026/topics/plan.md"), shows("Mortar entry 9"), newestFirst] },
  { id: "log-with-many-phrasings", problem: 2, files: ODD_LOGS, input: { task: "Anything new about the canoe?", also: ["glaze shop checkout and returns page", "delivery of clay from Otto Krell", "studio calendar and workshops", "winter market stall rota", "boiler and plumber"], max_tokens: 500 }, checks: [shows("Canoe entry 14"), newestFirst, withinBudget] },
  { id: "log-only-in-a-phrasing", problem: 2, files: ODD_LOGS, input: { task: "Plan the studio calendar and the workshops", also: ["clay delivery from Otto Krell", "canoe with the neighbours"], max_tokens: 800 }, checks: [shows("Canoe entry 14"), newestFirst] },
  { id: "log-of-a-project-by-its-own-word", problem: 2, files: ODD_LOGS, input: { task: "Order the gate", also: ["garden wall 2026", "brick timber list for the garden wall"], max_tokens: 500 }, checks: [latestIn("projects/garden-wall-2026/topics/progress-gate.md"), shows("Hinge entry 11"), newestFirst] },
  { id: "log-in-parts", problem: 2, files: ODD_LOGS, input: { task: "Continue the paint in the boat shop" }, checks: [latestIn("areas/boat-shop-paint-log-2.md"), shows("Deck entry 13"), newestFirst] },
  { id: "log-in-parts-not-named", problem: 2, files: ODD_LOGS, input: { task: "Was the hull ordered as planned?", max_tokens: 500 }, checks: [shows("Deck entry 13"), newestFirst] },
  { id: "log-everyday-name", problem: 2, files: ODD_LOGS, input: { task: "Which weather app should I use on my phone?" }, checks: [noLatest, newestFirst] },
  { id: "log-rule-inside", problem: 2, files: ODD_LOGS, input: { task: "What happened with the app and the sign-in page?", max_tokens: 4000 }, checks: [shows("App entry 14", "Agents must never touch the sign-in page"), newestFirst] },
  { id: "log-newest-line-too-long", problem: 2, files: ODD_LOGS, input: { task: "Continue the barn roof", max_tokens: 500 }, checks: [{ what: "names the newest line first under Left out", ok: (a) => /\n## Left out[^\n]*\n- [^\n]*areas\/barn-roof-log\.md:19\b/.test(a.text) }, withinBudget] },
  { id: "log-not-named", problem: 2, files: TWO_LOGS, input: { task: "Book a dinner for Saturday with friends" }, checks: [newestFirst, noLatest] },
  { id: "log-not-named-second-user", problem: 2, files: IVO, input: { task: "Compare hotel prices for night 4 and the van" }, checks: [noLatest] },

  // 3. Dates
  { id: "dates-plan-my-week", problem: 3, files: TESSA, input: { task: "Plan my week", also: ["calendar, workshops and dates in the studio"], max_tokens: 4000 }, checks: comparable(TESSA, "12 September 2026", "open evening planned", "repaint the kiln room", "14 to 16 December", "Stocktake on 29 December") },
  { id: "dates-default-budget", problem: 3, files: TESSA, input: { task: "What is in the calendar?" }, checks: comparable(TESSA, "Kiln service on 11 December", "Yoga every Tuesday", "opened by the mayor") },
  { id: "dates-plans-for-the-weeks", problem: 3, files: IVO, input: { task: "Which plans do I have for the weeks ahead?", max_tokens: 4000 }, checks: comparable(IVO, "bike fair in Cologne", "agree the room prices", "renew the insurance", "open until 20 December", "Mirja's parents") },

  // 4. Long lines
  { id: "long-rules", problem: 4, files: TESSA, input: { task: "Compare the new clay price list and make a spreadsheet" }, checks: [longLast(TESSA, "preferences.md"), showsFrom("preferences.md", 14), namesLine(TESSA, "preferences.md", "Whenever a supplier sends")] },
  { id: "long-rule-that-matches", problem: 4, files: LONG_RULES, input: { task: "Plan a new route for guests, first time" }, checks: [longLast(LONG_RULES, "preferences.md"), showsFrom("preferences.md", 14), namesLine(LONG_RULES, "preferences.md", "Never ride a route")] },
  { id: "long-facts", problem: 4, files: LONG_FACTS, input: { task: "Kiln room refit: what do I need to know?" }, checks: [longLast(LONG_FACTS, "areas/kiln-room.md"), shows("costs £8,200", "11 January 2027", "Nell Astbury", "nine days", "steel", "savings account"), accounts(LONG_FACTS, "areas/kiln-room.md")] },
  { id: "long-facts-small", problem: 4, files: LONG_FACTS, input: { task: "Kiln room refit: what do I need to know?", max_tokens: 800 }, checks: [longLast(LONG_FACTS, "areas/kiln-room.md"), shows("costs £8,200", "11 January 2027", "Nell Astbury"), accounts(LONG_FACTS, "areas/kiln-room.md")] },

  // 5. Small budgets
  { id: "small-300-supplier", problem: 5, files: TESSA, input: { task: "Order clay from Otto", max_tokens: 300 }, checks: [showsFrom("preferences.md", 1), showsFrom("people/otto-krell.md", 1), withinBudget] },
  { id: "small-300-log", problem: 5, files: TESSA, input: { task: "Continue the glaze shop", max_tokens: 300 }, checks: [showsFrom("preferences.md", 1), shows("Next: write the returns page"), withinBudget] },
  { id: "small-300-second-user", problem: 5, files: IVO, input: { task: "Book rooms with Lars for the spring tour", max_tokens: 300 }, checks: [showsFrom("preferences.md", 1), { what: "shows a line about Lars or the tour", ok: (a) => count(a.text, "people/lars-penning.md") + count(a.text, "areas/spring-tour.md") >= 1 }, withinBudget] },
  { id: "small-800-supplier", problem: 5, files: TESSA, input: { task: "Order clay from Otto", max_tokens: 800 }, checks: [showsFrom("preferences.md", 4), showsFrom("people/otto-krell.md", 2), withinBudget] },
  { id: "small-800-log", problem: 5, files: IVO, input: { task: "Continue the spring tour", max_tokens: 800 }, checks: [showsFrom("preferences.md", 4), shows("booking page is open", "night 4 is not booked"), withinBudget] },

  // 6. One copy
  { id: "size-default", problem: 6, files: TESSA, input: { task: "Continue the glaze shop and tell me what is left" }, checks: oneCopy("Unfinished: 5 products") },
  { id: "size-small", problem: 6, files: IVO, input: { task: "Which plans do I have for the weeks ahead?", max_tokens: 800 }, checks: oneCopy("agree the room prices") },
  { id: "size-large", problem: 6, files: IVO, input: { task: "Continue the spring tour", max_tokens: 4000 }, checks: oneCopy("night 4 is not booked") },
  { id: "size-long-task", problem: 6, files: TESSA, input: { task: `Order clay from Otto. ${WANDER}. `.repeat(30), max_tokens: 1000 }, checks: [withinBudget] },

  // 7. Contact lines
  { id: "contact-plan-week", problem: 7, files: TESSA, input: { task: "Plan the glaze course at the studio with Tessa Marlowe" }, checks: [before("Glaze course with Ines", "Reach her on"), before("runs Marlowe Pots", "Reach her on"), namesLine(TESSA, "profile.md", "Reach her on"), unaltered(TESSA)] },
  { id: "contact-in-a-useful-line", problem: 7, files: TESSA, input: { task: "The studio boiler leaks. What do we know about it?" }, checks: [shows("01584 496 0142"), unaltered(TESSA)] },
  { id: "contact-clay-stock", problem: 7, files: TESSA, input: { task: "How much porcelain does Otto Krell sell us?" }, checks: [before("clay and the porcelain", "Otto's mobile"), namesLine(TESSA, "people/otto-krell.md", "Otto's mobile"), unaltered(TESSA)] },
  { id: "contact-hotel-price", problem: 7, files: IVO, input: { task: "Work out the price of the Monschau hotel for ten people" }, checks: [shows("12% off"), before("hotel in Monschau where", "can be reached"), namesLine(IVO, "people/lars-penning.md", "can be reached"), unaltered(IVO)] },
  { id: "contact-needed-phone", problem: 7, files: TESSA, input: { task: "Phone the plumber about the studio boiler" }, checks: [shows("01584 496 0142"), unaltered(TESSA)] },
  { id: "contact-needed-without-a-word-for-it", problem: 7, files: APPLY, input: { task: "Fill in the grant application for the studio" }, checks: [shows("+44 7700 900417 or tessa@marlowepots.example", "Company number 07123456"), unaltered(APPLY)] },
  { id: "contact-lookalikes", problem: 7, files: APPLY, input: { task: "Fix the build of the pattern library and publish it" }, checks: [shows("git@code.example:pots/patterns.git", "kilnpack@4.171.0", "deploy@build.pots.example"), unaltered(APPLY)] },

  // The third memory
  { id: "third-rules", problem: 1, files: NADIA, input: { task: "Write the caption for the plum cake photo" }, checks: [shows("nadia-tone.md says", "Femi has tasted it", "Go ahead with bookings", "a joke in the second line"), showsFrom("preferences.md", 12), before("Femi has tasted it", "before they change a menu")] },
  { id: "third-log", problem: 2, files: NADIA, input: { task: "Pick up the plum book again. What is still open?" }, checks: [newestFirst, shows("Still to do: find a room", "500 copies ordered"), before("Still to do", "colours."), accounts(NADIA, "projects/plum-book/topics/print-log.md")] },
  { id: "third-dates", problem: 3, files: NADIA, input: { task: "When are the next supper clubs, and is Femi there?", also: ["barn kitchen booking"], max_tokens: 4000 }, checks: comparable(NADIA, "at the mill on 5 December", "Femi is away", "Book the barn kitchen", "23 January 2027", "sister Lola") },
  { id: "third-long", problem: 4, files: NADIA, input: { task: "The plan for the event changes: write the list of what to bring" }, checks: [longLast(NADIA, "preferences.md"), namesLine(NADIA, "preferences.md", "For each event"), namesLine(NADIA, "preferences.md", "When a plan changes")] },
  { id: "third-small", problem: 5, files: NADIA, input: { task: "Menu for the barn", max_tokens: 300 }, checks: [showsFrom("preferences.md", 1), showsFrom("areas/events.md", 1), withinBudget] },
  { id: "third-size", problem: 6, files: NADIA, input: { task: "Pick up the plum book again. What is still open?" }, checks: oneCopy("Still to do: find a room") },
  { id: "third-contact", problem: 7, files: NADIA, input: { task: "Can Femi Adler cook on 23 January?" }, checks: [before("cooks at the supper clubs", "Femi: "), shows("23 January 2027"), namesLine(NADIA, "people/femi-adler.md", "Femi: "), unaltered(NADIA)] },
];

// ---------------------------------------------------------------------------
// Running them
// ---------------------------------------------------------------------------

/** One answer as an MCP client receives it. */
export async function answer(c: Pick<Case, "files" | "input">): Promise<Answer> {
  const store = new InMemoryStore();
  await store.seed(c.files);
  const ctx: ToolContext = { store, actor: { client: "bench", user: "bench" }, now: () => PROBLEMS_NOW };
  const out = await runTool(TOOLS.find((t) => t.name === "memory_brief")!, ctx, c.input);
  if (out.isError) throw new Error(JSON.stringify(out.content));
  const text = out.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  const data = out.structuredContent as { tokens: number };
  return { text, json: JSON.stringify(data), tokens: data.tokens, max: c.input.max_tokens ?? 2000 };
}

export interface Outcome {
  id: string;
  problem: Case["problem"];
  passed: number;
  failed: string[];
  answer: Answer;
}

export async function runProblems(): Promise<Outcome[]> {
  return Promise.all(
    CASES.map(async (c) => {
      const a = await answer(c);
      const failed = c.checks.filter((k) => !k.ok(a)).map((k) => k.what);
      return { id: c.id, problem: c.problem, passed: c.checks.length - failed.length, failed, answer: a };
    }),
  );
}
