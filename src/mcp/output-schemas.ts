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
import { RUN_OUTPUT_SCHEMAS } from "./run-output-schemas.ts";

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

/** A stored fact line quoted by memory_save_session. */
const storedLine = z.looseObject({ path: z.string(), id: z.string(), line: lineNumber, text: z.string(), text_below: z.string().optional(), tag: provenance, at: z.string().nullable() });

/** A stored line close to a fact of memory_save_session: a candidate to compare, nothing more. */
const similarLine = z.looseObject({ id: z.string(), path: z.string(), line: lineNumber, text: z.string(), text_below: z.string().optional(), date: z.string().nullable() });

const fileEntry = z.looseObject({
  /**
   * "memory" for fact files; "document" and "file" entries carry their own fields too (title, source_url, mime_type...).
   * They also fill the memory-file fields (facts 0, aliases [], stale false) so every entry has the same core shape and
   * older clients that read only those fields keep working.
   */
  type: z.enum(["memory", "document", "file"]),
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

const lineRef = {
  path: z.string(),
  line: lineNumber,
  text: z.string(),
  tag: provenance,
  from: isoDate.optional(),
  at: z.string().optional(),
  line_id: z.string(),
};

const searchResult = z.looseObject({
  type: z.enum(["memory", "document", "file"]),
  /** For a hit in a document part: the document's index.md. */
  document: z.string().optional(),
  path: z.string(),
  line: lineNumber,
  text: z.string(),
  tag: provenance,
  from: isoDate.optional(),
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
  older_same_key: z.array(z.looseObject({ ...lineRef, id: z.string(), version: z.string() })).optional(),
  compare_with: z.array(z.looseObject({ age: z.enum(["newer", "older"]), ...lineRef })).optional(),
});

const supersedeHint = z.looseObject({
  index: count,
  key: z.string(),
  current_line_id: z.string(),
  current_text: z.string(),
  planned_line_id: z.string().optional(),
});

const possibleUpdate = z.looseObject({
  index: count,
  new_line_id: z.string(),
  line_id: z.string(),
  path: z.string(),
  line: lineNumber,
  current_text: z.string(),
  at: z.string().optional(),
  grade: z.literal("check"),
  supersede_with: z.looseObject({ path: z.string(), line_id: z.string(), new_line: z.string(), stored_line_id: z.string() }),
});

const evalLogResult = {
  id: z.string(),
  path: z.string(),
  version: z.string(),
  record: z.looseObject({}),
};

const NOT_SENT = "[] means not sent when lists_included is false.";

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
  planned: z.array(z.looseObject({ text: z.string(), from: isoDate, path: z.string(), line: lineNumber, id: z.string(), wrapped_text_may_belong_to: z.string().optional() })).optional(),
  wrapped_text_may_belong_to: z.string().optional(),
  may_belong_to_closed_line: z.string().optional(),
  may_be_replaced_by: z.string().optional(),
});

const documentMeta = {
  path: z.string(),
  slug: z.string(),
  project: z.string().optional(),
  version: z.string(),
  title: z.string(),
  description: z.string(),
  source_url: z.string(),
  source_type: z.string(),
  captured_at: z.string(),
  parts: count,
  bytes: count,
  sha256: z.string(),
};

const storedFileMeta = {
  path: z.string(),
  slug: z.string(),
  project: z.string().optional(),
  version: z.string(),
  title: z.string(),
  description: z.string(),
  filename: z.string(),
  mime_type: z.string(),
  size: count,
  sha256: z.string(),
  source: z.string().optional(),
  captured_at: z.string(),
  privacy_scan: z.enum(["extracted_text", "none"]),
};

export const OUTPUT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  memory_brief: z.looseObject({
    notice,
    head: z.string(),
    task: z.string(),
    brief: z.string(),
    tokens: count,
    lists_included: z.boolean().optional().describe("Whether the lists below were sent. When false, each of them is [] because it was not sent, which does not mean that there is nothing: read brief, or ask with data: true."),
    data_tokens: count.optional(),
    sections: z.array(z.looseObject({ title: z.string(), items: z.array(briefItem) })).describe(NOT_SENT),
    open_runs: z.array(z.looseObject({ id: z.string(), title: z.string(), status: z.string() })).describe(NOT_SENT),
    lessons: z.array(briefItem).describe(NOT_SENT),
    check_first: z.array(z.looseObject({ about: z.string(), kind: z.string(), why: z.string(), items: z.array(briefItem).min(1) })).describe(NOT_SENT),
    to_read: z.array(z.looseObject({ kind: z.enum(["document", "file"]), title: z.string(), description: z.string(), path: z.string(), line: lineNumber.optional() })).describe(NOT_SENT),
    left_out: z.array(z.looseObject({ path: z.string(), why: z.string(), lines: z.array(lineNumber).optional() })).describe(NOT_SENT),
    notes: z.array(z.string()).describe(NOT_SENT),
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
    possible_updates: z.array(possibleUpdate),
  }),
  memory_supersede: z.looseObject({
    notice,
    path: z.string(),
    version: z.string(),
    superseded: z.looseObject({ line_id: z.string(), text: z.string(), until: isoDate }),
    new_line: z.looseObject({ line_id: z.string(), text: z.string(), key: z.string().optional(), moved_from: z.string().optional() }),
  }),
  memory_str_replace: z.looseObject({
    path: z.string(),
    version: z.string(),
  }),
  memory_delete: z.looseObject({
    path: z.string(),
    deleted: z.literal(true),
  }),
  memory_save_document: z.looseObject({
    ...documentMeta,
    replaced: z.boolean(),
    unchanged: z.boolean(),
    appended: z.literal(true).optional(),
    previous_captured_at: z.string().optional(),
    cleanup_failed: z.array(z.string()).optional(),
  }),
  memory_read_document: z.looseObject({
    notice,
    ...documentMeta,
    part: lineNumber,
    offset: count,
    end: count,
    part_chars: count,
    content: z.string(),
    next: z.looseObject({ part: lineNumber, offset: count, join: z.enum(["", "\n"]) }).optional(),
  }),
  memory_delete_document: z.looseObject({
    path: z.string(),
    deleted: z.literal(true),
    parts_deleted: count,
  }),
  memory_request_upload: z.looseObject({
    path: z.string(),
    slug: z.string(),
    upload_id: z.string(),
    upload_url: z.string(),
    method: z.literal("PUT"),
    headers: z.record(z.string(), z.string()),
    expires_at: z.string(),
    max_bytes: count,
    curl: z.string(),
  }),
  memory_complete_upload: z.looseObject({
    ...storedFileMeta,
    already_completed: z.boolean().optional(),
    privacy_note: z.string().optional(),
  }),
  memory_get_file: z.looseObject({
    notice,
    ...storedFileMeta,
    download_url: z.string(),
    expires_at: z.string(),
    curl: z.string(),
    privacy_note: z.string(),
    extracted_text: z.string(),
    extracted_text_truncated: z.boolean(),
    next_offset: count.optional(),
  }),
  memory_delete_file: z.looseObject({
    path: z.string(),
    deleted: z.literal(true),
    bytes_deleted: z.boolean(),
    key: z.string().optional(),
  }),
  memory_clean_up_files: z.looseObject({
    dry_run: z.boolean(),
    orphans: z.array(z.string()),
    orphan_bytes: count,
    markers: count,
    more: z.boolean(),
    cursor: z.string().optional(),
  }),
  memory_save_session: z.looseObject({
    notice,
    dry_run: z.boolean(),
    save_id: z.string().nullable(),
    commit: z.string().nullable(),
    results: z.array(
      z.looseObject({
        text: z.string(),
        action: z.enum(["added", "merged", "superseded", "already_known", "dropped", "needs_decision"]),
        path: z.string().nullable(),
        id: z.string().nullable(),
        reason: z.string(),
        existing: storedLine.optional(),
        similar: z.array(similarLine).max(3).optional(),
        candidates: z.array(storedLine).optional(),
        paths: z.array(z.string()).optional(),
        next: z.array(z.looseObject({ when: z.string(), send: z.looseObject({ text: z.string(), tag: provenance }) })).optional(),
      }),
    ),
    /** There when an added fact has similar lines: what to do if one is out of date. */
    note: z.string().optional(),
    undo: z.looseObject({ tool: z.literal("memory_undo"), save_id: z.string() }).nullable(),
    /** Similar lines or shared keys the last nightly tidy listed and nobody has settled. */
    open_decisions: z.array(z.looseObject({ kind: z.string(), key: z.string().optional(), lines: z.array(storedLine), why: z.string() })).optional(),
  }),
  memory_undo: z.looseObject({
    save_id: z.string(),
    undid: z.string(),
    commit: z.string().nullable(),
    files: z.array(z.string()),
  }),
  log_handback: z.looseObject(evalLogResult),
  log_outcome: z.looseObject({ ...evalLogResult, handback_id: z.string() }),
  ...RUN_OUTPUT_SCHEMAS,
};

/** For a tool with no explicit entry: any JSON object. */
export const GENERIC_OUTPUT_SCHEMA = z.looseObject({});

export function outputSchemaFor(toolName: string): z.ZodType {
  return Object.hasOwn(OUTPUT_SCHEMAS, toolName) ? OUTPUT_SCHEMAS[toolName]! : GENERIC_OUTPUT_SCHEMA;
}
