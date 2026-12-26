// outputSchema for every tool (DESIGN 7.9): the shape of each tool's structuredContent, as zod v4 schemas.
//
// Decisions:
// - Every object is loose (z.looseObject): the stable fields are typed, and any field a later
//   version adds passes through. DESIGN 7.1 only ever adds output fields, so an older schema must
//   never reject a newer result; the SDK turns a failed output validation into an isError result.
// - Fields a tool always returns are required, so a refactor that drops one fails the schema test
//   (tests/mcp-output-schemas.test.ts) instead of silently changing the contract. Fields a tool
//   only sometimes returns are optional. memory_search `degraded` is left to the loose object
//   because its shape belongs to the retrieval engine, not to this contract.
// - Error results (isError) carry no structuredContent; the SDK skips output validation for them.
// - A tool with no entry here gets GENERIC_OUTPUT_SCHEMA so the server still advertises an
//   outputSchema for it; tests/mcp-output-schemas.test.ts fails for any TOOLS entry without an
//   explicit schema, so the fallback never ships silently for a real tool.
import { z } from "zod";

const provenance = z.enum(["stated", "inferred", "observed"]).nullable();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const count = z.int().nonnegative();
const lineNumber = z.int().positive();

/**
 * Present on every result that carries memory content (DESIGN 2.4), including stored text quoted
 * back by a write: memory_append's needs_supersede[].current_text and memory_supersede's
 * superseded.text and new_line.text.
 */
const notice = z.string().min(1);

const channelScore = z.looseObject({ rank: lineNumber, score: z.number() });

const fileEntry = z.looseObject({
  path: z.string(),
  name: z.string(),
  description: z.string(),
  aliases: z.array(z.string()),
  version: z.string(),
  updated: z.string().optional(),
  review_after: z.string().optional(),
  facts: count,
  stale: z.boolean(),
});

const frontmatter = z.looseObject({
  name: z.string(),
  description: z.string(),
  aliases: z.array(z.string()),
  sources: z.array(z.string()),
  updated: z.string().optional(),
  review_after: z.string().optional(),
});

const readFact = z.looseObject({
  line: lineNumber,
  id: z.string(),
  tag: provenance,
  key: z.string().optional(),
  from: isoDate.optional(),
  until: isoDate.optional(),
  supersedes: z.string().optional(),
  superseded_by: z.string().optional(),
  current: z.boolean(),
});

const searchResult = z.looseObject({
  path: z.string(),
  line: lineNumber,
  text: z.string(),
  tag: provenance,
  at: z.string().optional(),
  stale: z.boolean(),
  score: z.number(),
  version: z.string(),
  id: z.string(),
  line_id: z.string(),
  key: z.string().optional(),
  until: isoDate.optional(),
  superseded_by: z.string().optional(),
  channels: z.record(z.string(), channelScore),
});

const supersedeHint = z.looseObject({
  index: count,
  key: z.string(),
  current_line_id: z.string(),
  current_text: z.string(),
  planned_line_id: z.string().optional(),
});

const evalLogResult = {
  id: z.string(),
  path: z.string(),
  version: z.string(),
  record: z.looseObject({}),
};

const briefItem = z.looseObject({
  text: z.string(),
  path: z.string(),
  line: lineNumber,
  id: z.string(),
  at: isoDate.nullable(),
  tag: provenance,
  why: z.string(),
  stale: z.boolean(),
  section: z.string().optional(),
  until: isoDate.optional(),
  planned: z.array(z.looseObject({ text: z.string(), from: isoDate, path: z.string(), line: lineNumber, id: z.string() })).optional(),
  may_be_replaced_by: z.string().optional(),
});

export const OUTPUT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  memory_brief: z.looseObject({
    notice,
    head: z.string(),
    task: z.string(),
    brief: z.string(),
    tokens: count,
    sections: z.array(z.looseObject({ title: z.string(), items: z.array(briefItem) })),
    // The run's own fields belong to contract A.
    open_runs: z.array(z.looseObject({ id: z.string(), title: z.string(), status: z.string() })),
    lessons: z.array(briefItem),
    check_first: z.array(z.looseObject({ about: z.string(), kind: z.string(), why: z.string(), items: z.array(briefItem).min(1) })),
    left_out: z.array(z.looseObject({ path: z.string(), why: z.string(), lines: z.array(lineNumber).optional() })),
    notes: z.array(z.string()),
  }),
  memory_list: z.looseObject({
    notice,
    head: z.string(),
    count,
    files: z.array(fileEntry),
    truncated: z.boolean(),
  }),
  memory_read: z.looseObject({
    notice,
    path: z.string(),
    version: z.string(),
    frontmatter,
    stale: z.boolean(),
    offset: lineNumber,
    last_line: count,
    total_lines: count,
    next_offset: lineNumber.optional(),
    content: z.string(),
    as_of: isoDate,
    facts: z.array(readFact),
  }),
  memory_search: z.looseObject({
    notice,
    head: z.string(),
    query: z.string(),
    count,
    results: z.array(searchResult),
    truncated: z.boolean(),
    mode: z.enum(["lexical", "hybrid"]),
    channels: z.array(z.string()),
    as_of: isoDate,
  }),
  memory_write: z.looseObject({
    path: z.string(),
    version: z.string(),
    created: z.boolean(),
  }),
  memory_append: z.looseObject({
    notice,
    path: z.string(),
    version: z.string(),
    created: z.boolean(),
    appended: z.array(z.string()),
    skipped: z.array(z.string()),
    needs_supersede: z.array(supersedeHint),
  }),
  memory_supersede: z.looseObject({
    notice,
    path: z.string(),
    version: z.string(),
    superseded: z.looseObject({ line_id: z.string(), text: z.string(), until: isoDate }),
    new_line: z.looseObject({ line_id: z.string(), text: z.string(), key: z.string().optional() }),
  }),
  memory_str_replace: z.looseObject({
    path: z.string(),
    version: z.string(),
  }),
  memory_delete: z.looseObject({
    path: z.string(),
    deleted: z.literal(true),
  }),
  log_handback: z.looseObject(evalLogResult),
  log_outcome: z.looseObject({ ...evalLogResult, handback_id: z.string() }),
};

/** For a tool with no explicit entry: any JSON object. */
export const GENERIC_OUTPUT_SCHEMA = z.looseObject({});

export function outputSchemaFor(toolName: string): z.ZodType {
  return Object.hasOwn(OUTPUT_SCHEMAS, toolName) ? OUTPUT_SCHEMAS[toolName]! : GENERIC_OUTPUT_SCHEMA;
}
