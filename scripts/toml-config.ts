// Small, line-based edits of the few settings our scripts change in a Wrangler TOML file. Not a TOML parser:
// it reads and writes `key = "value"` lines inside [table] and [[array]] blocks, and leaves every other line
// (comments, the user's own settings) exactly as it was. No dependency, so it runs before `npm ci` matters.

const HEADER = /^\s*\[\[?\s*([A-Za-z0-9_."-]+)\s*\]\]?\s*(#.*)?$/;

export interface Block {
  /** "" for the lines before the first header. */
  table: string;
  start: number;
  /** One past the last line. */
  end: number;
}

export function blocks(text: string): Block[] {
  const lines = text.split("\n");
  const out: Block[] = [{ table: "", start: 0, end: lines.length }];
  lines.forEach((line, i) => {
    const m = HEADER.exec(line);
    if (!m) return;
    (out[out.length - 1] as Block).end = i;
    out.push({ table: m[1] as string, start: i, end: lines.length });
  });
  return out;
}

const keyLine = (key: string): RegExp => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`);

function valueIn(lines: string[], block: Block, key: string): string | undefined {
  for (let i = block.start; i < block.end; i++) {
    const m = keyLine(key).exec(lines[i] as string);
    if (m) return m[1];
  }
  return undefined;
}

/** A value that is set and is not a `<placeholder>` from the template. */
export function real(value: string | undefined): string | undefined {
  return value === undefined || value === "" || value.includes("<") ? undefined : value;
}

function find(text: string, table: string, where?: [string, string]): Block | undefined {
  const lines = text.split("\n");
  return blocks(text).find((b) => b.table === table && (!where || valueIn(lines, b, where[0]) === where[1]));
}

/** The string value of `key` in `table` ("" is the top of the file), or of the [[table]] whose `where` key matches. */
export function getValue(text: string, table: string, key: string, where?: [string, string]): string | undefined {
  const block = find(text, table, where);
  return block ? valueIn(text.split("\n"), block, key) : undefined;
}

/** Every value of `key` across all blocks called `table`. */
export function allValues(text: string, table: string, key: string): string[] {
  const lines = text.split("\n");
  return blocks(text)
    .filter((b) => b.table === table)
    .map((b) => valueIn(lines, b, key))
    .filter((v): v is string => v !== undefined);
}

function assertSafe(value: string): void {
  // eslint-disable-next-line no-control-regex
  if (/["\\\u0000-\u001f]/.test(value)) throw new Error("a config value may not hold quotes, backslashes or control characters");
}

/** Set `key` in an existing block, adding the line under the header if it is not there. */
function setIn(text: string, block: Block, key: string, value: string): string {
  assertSafe(value);
  const lines = text.split("\n");
  for (let i = block.start; i < block.end; i++) {
    if (keyLine(key).test(lines[i] as string)) {
      lines[i] = `${key} = "${value}"`;
      return lines.join("\n");
    }
  }
  lines.splice(block.table === "" ? block.start : block.start + 1, 0, `${key} = "${value}"`);
  return lines.join("\n");
}

function append(text: string, header: string, entries: Record<string, string>): string {
  const body = Object.entries(entries).map(([k, v]) => {
    assertSafe(v);
    return `${k} = "${v}"`;
  });
  return `${text.replace(/\n*$/, "")}\n\n${header}\n${body.join("\n")}\n`;
}

export function setVar(text: string, key: string, value: string): string {
  const vars = find(text, "vars");
  return vars ? setIn(text, vars, key, value) : append(text, "[vars]", { [key]: value });
}

export function setTop(text: string, key: string, value: string): string {
  return setIn(text, blocks(text)[0] as Block, key, value);
}

export interface Binding {
  table: "kv_namespaces" | "d1_databases" | "vectorize" | "ai";
  binding: string;
  values: Record<string, string>;
}

/** Add the binding, or update its values if a block for it is already there. */
export function upsertBinding(text: string, { table, binding, values }: Binding): string {
  const where: [string, string] = ["binding", binding];
  if (!find(text, table, where)) {
    return append(text, table === "ai" ? "[ai]" : `[[${table}]]`, { binding, ...values });
  }
  let out = text;
  for (const [key, value] of Object.entries(values)) out = setIn(out, find(out, table, where) as Block, key, value);
  return out;
}

/** Drop a binding block (its header and settings; the comments after it stay). */
export function removeBinding(text: string, table: Binding["table"], binding: string): string {
  const block = find(text, table, ["binding", binding]);
  if (!block) return text;
  const lines = text.split("\n");
  let end = block.start + 1;
  while (end < block.end && /^\s*[A-Za-z0-9_]+\s*=/.test(lines[end] as string)) end++;
  lines.splice(block.start, end - block.start);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Notes our scripts keep for themselves, e.g. the (public) OAuth client id, as `# commonplace: key = "value"`. */
export function getNote(text: string, key: string): string | undefined {
  return new RegExp(`^# commonplace: ${key} = "([^"]*)"$`, "m").exec(text)?.[1];
}

export function setNote(text: string, key: string, value: string): string {
  assertSafe(value);
  const line = `# commonplace: ${key} = "${value}"`;
  const re = new RegExp(`^# commonplace: ${key} = "[^"]*"$`, "m");
  return re.test(text) ? text.replace(re, () => line) : `${line}\n${text}`;
}

/**
 * Copies the Durable Object binding and migration of the template into a config that has none, as older ones do.
 * The two go together, and a config that already has either is left alone.
 */
export function withObjects(text: string, template: string): string {
  const tables = ["durable_objects.bindings", "migrations"];
  const has = (t: string): boolean => blocks(t).some((b) => tables.includes(b.table) || b.table === "durable_objects");
  if (has(text) || !has(template)) return text;
  const lines = template.split("\n");
  const wanted = blocks(template)
    .filter((b) => tables.includes(b.table))
    .map((b) => lines.slice(b.start, b.end).filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#")).join("\n"));
  return `${text.replace(/\n*$/, "")}\n\n${wanted.join("\n\n")}\n`;
}

/**
 * Copies the template's nightly schedule into a config without a [triggers] table, as older ones are. A config that has
 * one is left alone, also when its list of crons is empty: that is how the owner turns the schedule off.
 */
export function withTriggers(text: string, template: string): string {
  const block = find(template, "triggers");
  if (find(text, "triggers") || /^\s*triggers\s*[.=]/m.test(text) || !block) return text;
  const crons = template.split("\n").slice(block.start, block.end).find((l) => /^\s*crons\s*=/.test(l));
  return crons ? `${text.replace(/\n*$/, "")}\n\n[triggers]\n${crons}\n` : text;
}
