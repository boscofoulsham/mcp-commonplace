// Input schemas and checks for the run tools: lengths and sizes, https-only URLs, and the same privacy
// filter as memory on every piece of text, including keys and values nested in event data.
import { z } from "zod";
import { LONE_SURROGATE } from "../format.ts";
import { assertNoPrivateData } from "../privacy.ts";
import { MemoryError } from "../types.ts";
import { EVENT_KINDS, LIMITS_RUNS as L, RUN_STATUSES, VERDICTS, type Needs, type NewEvent } from "./types.ts";

/** Control characters other than tab, line feed and carriage return. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

const plain = (s: string) => !CONTROL.test(s) && !new RegExp(LONE_SURROGATE.source).test(s);

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => s.trim() !== "", "must not be empty")
    .refine(plain, "must not contain control characters");

const line = (max: number) => text(max).refine((s) => !LINE_BREAK.test(s), "must be one line");

function httpsUrl(value: string): URL | null {
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value) || !plain(value)) return null;
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "" ? url : null;
  } catch {
    return null;
  }
}

const url = z
  .string()
  .max(L.url)
  .refine((s) => httpsUrl(s) !== null, "must be an https URL without a user name or password");

export const fields = {
  id: z.string().min(1).max(64),
  title: line(L.title),
  repo: line(L.repo),
  chat_url: url,
  agent: line(L.agent),
  result: text(L.result),
  status: z.enum(RUN_STATUSES),
  needs: z.object({
    question: text(L.question),
    options: z.array(line(L.option)).max(L.options).nullable().optional(),
    url: url.nullable().optional(),
  }),
  event: z.object({
    kind: z.enum(EVENT_KINDS),
    text: text(L.eventText).nullable().optional(),
    data: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
};

function invalid(message: string, hint = "Check the tool's input schema and try again."): MemoryError {
  return new MemoryError("INVALID_FORMAT", `Invalid tool input: ${message}`, { hint });
}

/** Refuses private data, naming the field (never the value). */
export function checkPrivacy(field: string, value: string): void {
  try {
    assertNoPrivateData(value, { path: `runs/${field}` });
  } catch (err) {
    if (!(err instanceof MemoryError)) throw err;
    throw new MemoryError(err.code, `${field}: ${err.message}`, {
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.details ? { details: { ...err.details, field } } : {}),
    });
  }
}

/** Scans a URL as given and as it will be stored. Returns the stored form. */
export function normaliseUrl(field: string, value: string): string {
  const stored = httpsUrl(value)!.href;
  checkPrivacy(field, value);
  if (stored !== value) checkPrivacy(field, stored);
  return stored;
}

export function normaliseNeeds(needs: z.output<typeof fields.needs>): Needs {
  checkPrivacy("needs.question", needs.question);
  const options = needs.options ?? [];
  for (const option of options) checkPrivacy("needs.options", option);
  return { question: needs.question, options, url: needs.url ? normaliseUrl("needs.url", needs.url) : null };
}

/** Every key, every value and every "key: value" pair, one per line, for the privacy filter. */
function dataLines(value: unknown, key: string | null, depth: number, out: string[]): void {
  if (depth > L.dataDepth) throw invalid(`event.data is nested more than ${L.dataDepth} levels deep`);
  if (key !== null) {
    if (!plain(key)) throw invalid("event.data keys must not contain control characters");
    out.push(key);
  }
  if (Array.isArray(value)) {
    for (const item of value) dataLines(item, key, depth + 1, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) dataLines(v, k, depth + 1, out);
  } else {
    if (typeof value === "string" && !plain(value)) throw invalid("event.data must not contain control characters");
    out.push(String(value));
    if (key !== null) out.push(`${key}: ${String(value)}`);
  }
}

const checkData = z.looseObject({
  claim: z.string().min(1),
  verdict: z.enum(VERDICTS),
  evidence: z.unknown().optional(),
  checker: z.unknown().optional(),
});

export function normaliseEvent(event: z.output<typeof fields.event>): NewEvent {
  const body = event.text ?? null;
  if (body !== null) checkPrivacy("event.text", body);
  let data = event.data ?? null;
  if (event.kind === "check") {
    const parsed = checkData.safeParse(data);
    if (!parsed.success) {
      throw invalid("a check event needs data with a claim and a verdict", `verdict is one of ${VERDICTS.join(", ")}.`);
    }
    data = { ...data, evidence: parsed.data.evidence ?? null, checker: parsed.data.checker ?? null };
  }
  if (data !== null) {
    const json = JSON.stringify(data);
    if (json.length > L.eventData) throw invalid(`event.data is over ${L.eventData} characters of JSON`);
    const lines: string[] = [];
    dataLines(data, null, 0, lines);
    checkPrivacy("event.data", lines.join("\n"));
  }
  return { kind: event.kind, text: body, data };
}
