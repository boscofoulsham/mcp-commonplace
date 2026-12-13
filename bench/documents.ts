// Synthetic documents for the documents suite: three long texts about the same Snoozly topics as the
// fact corpus, so their passages compete with the facts in search. Generated, not hand-written, so they
// can be long (about 150 KB each, several parts) and deterministic. Each holds a few planted statements,
// found nowhere else, that bench/queries/documents.jsonl asks about.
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
    ],
    lines: 2000,
  },
];

function text(spec: Spec): string {
  const out: string[] = [];
  for (let i = 0; i < spec.lines; i++) {
    const speaker = i % 3 === 0 ? "Alex" : i % 3 === 1 ? "Sam" : "Priya";
    out.push(`${speaker}: (${i + 1}) ${spec.turns[i % spec.turns.length]}.`);
  }
  // Plant the statements well past the first part.
  spec.planted.forEach((p, j) => {
    const at = Math.floor(spec.lines * (0.55 + 0.3 * j));
    out[at] = `Priya: ${p}.`;
  });
  return out.join("\n");
}

/** The documents as stored files (index.md plus parts), as memory_save_document would write them. */
export async function benchDocuments(now: Date): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  for (const spec of SPECS) {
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
      text(spec),
    );
    for (const f of [built.index, ...built.parts]) files.push({ path: f.path, content: f.content, version: await gitBlobSha(f.content) });
  }
  return files;
}
