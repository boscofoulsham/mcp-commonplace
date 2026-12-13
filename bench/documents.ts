// Synthetic documents for the documents suite: three long texts about the same Snoozly topics as the
// fact corpus, so their passages compete with the facts in search. Generated, not hand-written, so they
// can be long (about 150 KB each, several parts) and deterministic: each turn joins a speaker, an opener,
// one of the document's topic sentences and a closing phrase, picked by a seeded generator, so turns vary
// the way a real call does. Each document holds four planted statements, found nowhere else, that
// bench/queries/documents.jsonl asks about.
import { buildDocument, type DocumentFields } from "../src/core/documents.ts";
import { documentDir } from "../src/core/paths.ts";
import type { StoredFile } from "../src/core/types.ts";
import { gitBlobSha } from "../src/store/memory.ts";

interface Spec {
  slug: string;
  title: string;
  description: string;
  sourceType: DocumentFields["sourceType"];
  /** Everyday turns, cycled with a turn number so no two lines are identical. */
  turns: string[];
  /** Statements placed once each, deep in the text. */
  planted: string[];
  lines: number;
}

const SPECS: Spec[] = [
  {
    slug: "app-v2-launch-planning-call",
    title: "App v2 launch planning call",
    description: "Transcript of the app v2 launch planning call: launch date, feature freeze, onboarding rebuild, Apple Watch review.",
    sourceType: "transcript",
    turns: [
      "we went through the app v2 launch plan again and the onboarding rebuild is still the long pole",
      "the launch date depends on the Sleep Coach clinical sign-off and the feature freeze",
      "Apple Watch review times have been slow, so the watch app might ship after the main launch",
      "beta testers like the new onboarding but the widgets need another pass before launch",
      "marketing wants the launch announced two weeks ahead with the press kit ready",
      "the release plan has a staged rollout to ten percent of users first",
    ],
    planted: [
      "the launch war room will run from the Shoreditch office with pizza from Lardo on launch night",
      "Priya said the dark mode icons are blocked on the illustrator, who is away until the fourteenth",
      "the App Store screenshots will be shot on a borrowed iPhone because the test device has a cracked screen",
      "Tom will record the launch video voiceover himself since the agency quote came back at four thousand pounds",
    ],
    lines: 2200,
  },
  {
    slug: "sleep-coach-pricing-research",
    title: "Sleep Coach pricing research",
    description: "Pricing research notes for Sleep Coach: monthly and annual price points, trial length, churn by plan.",
    sourceType: "gdoc",
    turns: [
      "survey respondents compared the Sleep Coach monthly price with Calm and Headspace",
      "an annual plan discount reduced churn in the pricing test but lowered revenue per user",
      "the free trial length mattered more than the headline price for conversion",
      "pricing pages that led with the clinical evidence converted better",
      "users on the monthly plan churned faster after the second month",
      "a family plan was the most requested pricing change in interviews",
    ],
    planted: [
      "students in the Leeds focus group would pay at most three pounds a month and wanted a term-time pause",
      "the price sensitivity curve flattened above eleven pounds for parents of newborns",
      "night-shift nurses in the survey asked for a daytime sleep programme and said they would pay for it",
      "a gift subscription bought at Christmas renewed far less often than one people bought for themselves",
    ],
    lines: 2000,
  },
  {
    slug: "wellway-buyer-call",
    title: "Wellway buyer call",
    description: "Transcript of the Wellway pilot buyer call: store rollout, shelf placement, buyer feedback.",
    sourceType: "transcript",
    turns: [
      "the Wellway buyer asked how the pilot stores were chosen and how sell-through is measured",
      "store rollout depends on the pilot results in the first twelve stores",
      "shelf placement near the sleep aids aisle worked better than near the tech accessories",
      "buyer feedback was that the packaging needs the app download code more visible",
      "the pilot reporting will move to a weekly dashboard shared with the Wellway team",
      "Wellway wants exclusivity on the gift box bundle for the first quarter",
    ],
    planted: [
      "the Wellway buyer wants the Glasgow Fort store added because its manager runs a staff sleep challenge",
      "returns from the pilot were mostly the lavender gift box, crushed in the Bristol depot",
      "Wellway's planogram team needs the shelf-ready tray dimensions by the end of January",
      "the Cardiff store sold out on the first Saturday after a local radio mention",
    ],
    lines: 2000,
  },
];

const SPEAKERS = ["Alex", "Sam", "Priya", "Tom", "Hana"];
const OPENERS = ["", "So ", "Right, ", "I think ", "To be honest ", "Just to say, ", "Yes, and ", "One thing: "];
const CLOSERS = [
  "",
  ", at least that is my read",
  ", which we should check next week",
  ", and I can send the numbers after",
  ", though it depends on the team",
  ", so let us keep an eye on it",
  ", as we said last time",
];

/** Deterministic pseudo-random numbers (mulberry32), so every run builds the same text. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function text(spec: Spec, seed: number): string {
  const r = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const out: string[] = [];
  for (let i = 0; i < spec.lines; i++) {
    out.push(`${pick(SPEAKERS)}: ${pick(OPENERS)}${pick(spec.turns)}${pick(CLOSERS)}.`);
  }
  // Plant the statements well past the first part, spread through the rest.
  spec.planted.forEach((p, j) => {
    out[Math.floor(spec.lines * (0.4 + (0.5 * j) / spec.planted.length))] = `Priya: ${p}.`;
  });
  return out.join("\n");
}

/** The documents as stored files (index.md plus parts), as memory_save_document would write them. */
export async function benchDocuments(now: Date): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for (const [n, spec] of SPECS.entries()) {
    const dir = documentDir(spec.slug);
    const built = await buildDocument(
      dir,
      {
        slug: spec.slug,
        title: spec.title,
        description: spec.description,
        sourceUrl: `urn:bench:${spec.slug}`,
        sourceType: spec.sourceType,
        capturedAt: now.toISOString(),
        savedBy: "bench",
      },
      text(spec, 1000 + n),
    );
    for (const f of [built.index, ...built.parts]) files.push({ path: f.path, content: f.content, version: await gitBlobSha(f.content) });
  }
  return files;
}
