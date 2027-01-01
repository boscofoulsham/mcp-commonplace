// Safe deploy of an existing live Worker from Cloudflare Workers Builds (npm run deploy:live, docs/deploy.md).
//
// This repo is public and its wrangler.toml holds placeholders, so the live Worker is the only source of its own
// settings. The script reads them with the build's own credentials, writes an untracked config that keeps every
// one, deploys, checks the public URL, and puts the previous version back if the check fails.
//
//   npm run deploy:live                            deploy
//   npm run deploy:live -- --dry-run               read, build the config, bundle; change nothing
//   npm run deploy:live -- --rollback <version id> put an earlier version back to 100%
//
// Rules: anything not understood stops the deploy before it starts. Build logs may be shared, so output holds
// setting names, version ids and the script's own words: never a var value, resource id, URL, token or account id.
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, type ConfigInput } from "../src/worker/config.ts";

type Json = Record<string, unknown>;

export interface Binding extends Json {
  name: string;
  type: string;
}

export interface Deps {
  env: Record<string, string | undefined>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Runs Wrangler and returns everything it printed. The output holds var values: never print it as it is. */
  runWrangler: (args: string[], env: Record<string, string | undefined>) => Promise<{ code: number; output: string }>;
  /** The tracked wrangler.toml, parsed. */
  readToml: () => Promise<Json>;
  writeConfig: (text: string) => void;
  removeConfig: () => void;
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds on a clock that `sleep` moves. */
  now: () => number;
  log: (line: string) => void;
}

/** Generated config, next to wrangler.toml so relative paths mean the same. Gitignored, removed after each run. */
export const CONFIG_FILE = "wrangler.deploy-live.json";
const API = "https://api.cloudflare.com/client/v4";
const SECRETS = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "MEMORY_GITHUB_TOKEN"] as const;
const SECRET_TYPES = new Set(["secret_text", "secret_key"]);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SETUP_HINT = "A first deploy is a job for scripts/setup.sh (docs/setup.md), run once from your own machine.";

/** wrangler.toml settings that describe the code, so the repo decides them. */
const CODE_KEYS = [
  "main", "compatibility_date", "compatibility_flags", "observability", "triggers", "migrations", "rules", "alias", "define",
  "minify", "keep_names", "no_bundle", "find_additional_modules", "base_dir", "preserve_file_names", "upload_source_maps",
];
/** wrangler.toml settings the live Worker decides, or that do not matter to a deploy. Anything else stops it. */
const LIVE_KEYS = [
  "vars", "kv_namespaces", "d1_databases", "vectorize", "ai", "r2_buckets", "durable_objects", "ratelimits",
  "name", "build", "dev", "$schema", "workers_dev", "preview_urls",
];

/** A reason to stop that is safe to print. */
export class Stop extends Error {}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const isPlaceholder = (v: unknown): boolean => typeof v === "string" && /<[^<>]+>/.test(v);

// ---------------------------------------------------------------- Cloudflare API

interface ActiveVersion {
  id: string;
  percentage: number;
}

class Api {
  readonly #deps: Deps;
  readonly #token: string;
  #script = "";
  accountId = "";

  constructor(deps: Deps, token: string) {
    this.#deps = deps;
    this.#token = token;
  }

  /** Errors name the step, status and Cloudflare error codes only: the messages can hold account ids. */
  async call(what: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; result: unknown }> {
    let res: Response;
    let body: unknown;
    try {
      res = await this.#deps.fetch(API + path, {
        method: init.method ?? "GET",
        headers: { Authorization: `Bearer ${this.#token}`, "Content-Type": "application/json" },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(30_000),
      });
      body = await res.json().catch(() => null);
    } catch {
      throw new Stop(`Cloudflare API: could not ${what} (no answer).`);
    }
    if (res.status === 404) return { status: 404, result: null };
    if (!res.ok || !isObject(body) || body.success !== true) {
      const codes = isObject(body) ? list(body.errors).map((e) => e.code).filter((c) => typeof c === "number") : [];
      const hint = res.status === 401 || res.status === 403 ? " The build's API token may be missing a permission: see docs/deploy.md." : "";
      throw new Stop(`Cloudflare API: could not ${what} (HTTP ${res.status}${codes.length > 0 ? `, code ${codes.join(", ")}` : ""}).${hint}`);
    }
    return { status: res.status, result: body.result };
  }

  async script(what: string, path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
    const { status, result } = await this.call(what, `/accounts/${this.accountId}/workers/scripts/${this.#script}${path}`, init);
    if (status === 404) throw new Stop(`Cloudflare API: could not ${what} (HTTP 404).`);
    return result;
  }

  /** Find the account that holds the Worker and return the Worker's current settings. */
  async connect(script: string): Promise<Json> {
    this.#script = script;
    const given = this.#deps.env.CLOUDFLARE_ACCOUNT_ID ?? this.#deps.env.CF_ACCOUNT_ID;
    const accounts = given
      ? [given]
      : list((await this.call("list the token's accounts", "/accounts?per_page=50")).result).map((a) => a.id).filter((id) => typeof id === "string");
    const found: { id: string; settings: Json }[] = [];
    for (const id of accounts) {
      const { result } = await this.call("read the live Worker's settings", `/accounts/${id}/workers/scripts/${script}/settings`);
      if (isObject(result)) found.push({ id, settings: result });
    }
    if (found.length > 1) throw new Stop(`More than one of the token's accounts has a Worker named ${script}. Set CLOUDFLARE_ACCOUNT_ID.`);
    const [only] = found;
    if (!only) throw new Stop(`There is no live Worker named ${script} to update. ${SETUP_HINT}`);
    this.accountId = only.id;
    return only.settings;
  }

  /** Versions in the active deployment (the first in the list) with their share of traffic. */
  async active(): Promise<ActiveVersion[]> {
    const result = await this.script("read the active deployment", "/deployments");
    const [latest] = list(isObject(result) ? result.deployments : undefined);
    return list(latest?.versions).flatMap((v) => (typeof v.version_id === "string" ? [{ id: v.version_id, percentage: Number(v.percentage) }] : []));
  }

  async versionBindings(id: string): Promise<Binding[]> {
    const result = await this.script("read a version's bindings", `/versions/${id}`);
    const resources = isObject(result) ? result.resources : undefined;
    if (!isObject(resources)) throw new Stop("Cloudflare API: a version came back without its bindings.");
    return readBindings(resources.bindings);
  }

  async crons(): Promise<string[]> {
    const result = await this.script("read the cron triggers", "/schedules");
    return list(isObject(result) ? result.schedules : undefined).flatMap((s) => (typeof s.cron === "string" ? [s.cron] : [])).sort();
  }
}

// ---------------------------------------------------------------- Settings and config

export function readBindings(raw: unknown): Binding[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((b) => isObject(b) && typeof b.name === "string" && typeof b.type === "string")) {
    throw new Stop("Cloudflare API: the Worker's bindings came back in a form this script does not know.");
  }
  return raw as Binding[];
}

/** Text of the fields that make a binding what it is, for comparing two versions. Never printed. */
function identity(b: Binding, script: string): string {
  const own = b.script_name === script ? undefined : b.script_name;
  const parts: Record<string, unknown[]> = {
    plain_text: ["var", b.text],
    json: ["var", b.json],
    kv_namespace: [b.namespace_id],
    d1: [b.database_id ?? b.id],
    vectorize: [b.index_name],
    r2_bucket: [b.bucket_name, b.jurisdiction],
    durable_object_namespace: [b.class_name, own, b.environment],
    ratelimit: [b.namespace_id, b.simple],
  };
  const sorted = (_key: string, v: unknown): unknown => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v);
  return JSON.stringify([parts[b.type] ? b.type.replace(/^(plain_text|json)$/, "var") : b.type, ...(parts[b.type] ?? [])], sorted);
}

/** Names of bindings in `before` that are missing from `after` or point at something else. */
export function lostBindings(before: readonly Binding[], after: readonly Binding[], script: string): string[] {
  const now = new Map(after.map((b) => [b.name, identity(b, script)]));
  return before.filter((b) => now.get(b.name) !== identity(b, script)).map((b) => b.name);
}

/**
 * Durable Object bindings to classes of this Worker's own code. They come from wrangler.toml, because the class ships
 * with the code: the first deploy that has one creates it.
 */
export function ownObjects(toml: Json): Binding[] {
  const declared = isObject(toml.durable_objects) ? list(toml.durable_objects.bindings) : [];
  const created = new Set(list(toml.migrations).flatMap((m) => (Array.isArray(m.new_sqlite_classes) ? m.new_sqlite_classes : [])));
  return declared.filter((b) => b.script_name === undefined).map((b) => {
    if (typeof b.name !== "string" || typeof b.class_name !== "string" || !created.has(b.class_name)) {
      throw new Stop("wrangler.toml binds a Durable Object class that no migration creates (new_sqlite_classes).");
    }
    return { name: b.name, type: "durable_object_namespace", class_name: b.class_name };
  });
}

/** Fills in the class of a live binding to one of our own classes, should Cloudflare answer with the namespace id only. */
function withClass(bindings: readonly Binding[], own: readonly Binding[]): Binding[] {
  return bindings.map((b) => {
    const mine = b.type === "durable_object_namespace" && b.class_name === undefined && !b.script_name ? own.find((o) => o.name === b.name) : undefined;
    return mine ? { ...b, class_name: mine.class_name } : b;
  });
}

/** New bindings asked for through build variables. */
export function optionalBindings(env: Deps["env"]): Binding[] {
  const out: Binding[] = [];
  const take = (key: string, pattern: RegExp, make: (value: string) => Binding): void => {
    const value = env[key]?.trim();
    if (!value) return;
    if (!pattern.test(value)) throw new Stop(`Build variable ${key} does not have the expected form (docs/deploy.md).`);
    out.push(make(value));
  };
  take("RUNS_DB_ID", UUID, (v) => ({ name: "RUNS_DB", type: "d1", database_id: v }));
  take("INDEX_KV_ID", /^[0-9a-f]{32}$/, (v) => ({ name: "INDEX_KV", type: "kv_namespace", namespace_id: v }));
  take("VECTORIZE_INDEX", /^[a-z0-9][a-z0-9_-]{0,63}$/i, (v) => ({ name: "VECTORIZE", type: "vectorize", index_name: v }));
  take("FILES_BUCKET", /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, (v) => ({ name: "FILES", type: "r2_bucket", bucket_name: v }));
  const ai = env.ENABLE_AI?.trim().toLowerCase() ?? "";
  if (/^(1|true|on|yes)$/.test(ai)) out.push({ name: "AI", type: "ai" });
  else if (!/^(|0|false|off|no)$/.test(ai)) throw new Stop("Build variable ENABLE_AI must be true or false.");
  return out;
}

function text(b: Binding, field: string): string {
  const value = b[field];
  if (typeof value !== "string" || value === "") throw new Stop(`Live binding ${b.name} (${b.type}) came back without its ${field}.`);
  return value;
}

/** Wrangler config fields for a set of bindings. A type not listed here stops the deploy. */
export function bindingConfig(bindings: readonly Binding[], script: string): Json {
  const vars: Json = {};
  const kv: Json[] = [];
  const d1: Json[] = [];
  const vectorize: Json[] = [];
  const r2: Json[] = [];
  const durable: Json[] = [];
  const ratelimits: Json[] = [];
  let ai: Json | undefined;
  for (const b of bindings) {
    const binding = b.name;
    switch (b.type) {
      case "plain_text":
        if (typeof b.text !== "string") throw new Stop(`Live var ${binding} came back without its value.`);
        vars[binding] = b.text;
        break;
      case "json":
        if (b.json === undefined) throw new Stop(`Live var ${binding} came back without its value.`);
        vars[binding] = b.json;
        break;
      case "kv_namespace":
        kv.push({ binding, id: text(b, "namespace_id") });
        break;
      case "d1":
        d1.push({ binding, database_id: text(b.database_id === undefined ? { ...b, database_id: b.id } : b, "database_id") });
        break;
      case "vectorize":
        vectorize.push({ binding, index_name: text(b, "index_name") });
        break;
      case "r2_bucket":
        r2.push({ binding, bucket_name: text(b, "bucket_name"), ...(b.jurisdiction ? { jurisdiction: b.jurisdiction } : {}) });
        break;
      case "durable_object_namespace":
        if (b.dispatch_namespace) throw new Stop(`Live binding ${binding} uses a dispatch namespace, which this script does not handle.`);
        durable.push({
          name: binding,
          class_name: text(b, "class_name"),
          ...(b.script_name && b.script_name !== script ? { script_name: b.script_name } : {}),
          ...(b.environment ? { environment: b.environment } : {}),
        });
        break;
      case "ratelimit":
        if (!isObject(b.simple)) throw new Stop(`Live binding ${binding} (ratelimit) came back without its limit.`);
        ratelimits.push({ name: binding, namespace_id: text(b, "namespace_id"), simple: { limit: b.simple.limit, period: b.simple.period } });
        break;
      case "ai":
        if (ai) throw new Stop("The live Worker has two Workers AI bindings, which Wrangler cannot express.");
        ai = { binding };
        break;
      case "secret_text":
      case "secret_key":
        break; // Wrangler keeps existing secrets on every deploy.
      default:
        throw new Stop(`Live binding ${binding} has type ${b.type}, which this script does not know how to keep. Nothing was deployed.`);
    }
  }
  return {
    vars,
    kv_namespaces: kv,
    ...(d1.length > 0 ? { d1_databases: d1 } : {}),
    ...(vectorize.length > 0 ? { vectorize } : {}),
    ...(r2.length > 0 ? { r2_buckets: r2 } : {}),
    ...(durable.length > 0 ? { durable_objects: { bindings: durable } } : {}),
    ...(ratelimits.length > 0 ? { ratelimits } : {}),
    ...(ai ? { ai } : {}),
  };
}

/** Script-level settings a deploy would otherwise reset. */
function keptSettings(settings: Json): Json {
  const out: Json = {};
  if (list(settings.streaming_tail_consumers).length > 0) throw new Stop("The live Worker has streaming tail consumers, which this script does not know how to keep.");
  if (settings.logpush === true) out.logpush = true;
  if (list(settings.tail_consumers).length > 0) out.tail_consumers = settings.tail_consumers;
  if (isObject(settings.limits) && Object.keys(settings.limits).length > 0) out.limits = settings.limits;
  if (isObject(settings.cache_options) && settings.cache_options.enabled === true) out.cache = settings.cache_options;
  const placement = settings.placement;
  if (isObject(placement) && Object.keys(placement).length > 0) {
    const target = ["region", "host", "hostname"].filter((k) => typeof placement[k] === "string");
    if (target.length === 1) out.placement = { [target[0] as string]: placement[target[0] as string] };
    else if (placement.mode === "smart") out.placement = { mode: "smart" };
    else throw new Stop("The live Worker has a placement setting this script does not know how to keep.");
  }
  return out;
}

/** Paths of every string that still holds a <placeholder>. */
export function placeholders(value: unknown, path = ""): string[] {
  if (isPlaceholder(value)) return [path];
  if (Array.isArray(value)) return value.flatMap((v, i) => placeholders(v, `${path}[${i}]`));
  if (isObject(value)) return Object.entries(value).flatMap(([k, v]) => placeholders(v, path === "" ? k : `${path}.${k}`));
  return [];
}

export interface Plan {
  config: Json;
  /** Every binding the new version must have: the live ones, secrets included, plus any new optional ones. */
  expected: Binding[];
  added: string[];
  /** Durable Object classes this deploy creates. Cloudflare does not roll back past that. */
  creates: string[];
  /** The cron triggers in wrangler.toml, sorted; null without [triggers], which leaves the live ones alone. */
  crons: string[] | null;
  /** Whether this deploy sets the object's switch to off, because it creates the object and the switch was not set. */
  startsOff: boolean;
  notes: string[];
}

function declaredCrons(toml: Json): string[] | null {
  const crons = isObject(toml.triggers) ? toml.triggers.crons : undefined;
  if (crons === undefined) return null;
  if (!Array.isArray(crons) || !crons.every((c) => typeof c === "string")) throw new Stop("The crons under [triggers] in wrangler.toml must be a list of texts.");
  return [...crons].sort();
}

const SWITCH = "USE_MEMORY_ENGINE";

export function buildPlan(input: { toml: Json; settings: Json; bindings: Binding[]; subdomain: Json; env: Deps["env"] }): Plan {
  const { toml, settings, subdomain, env } = input;
  const own = ownObjects(toml);
  const bindings = withClass(input.bindings, own);
  const script = String(toml.name);
  const unknown = Object.keys(toml).filter((k) => !CODE_KEYS.includes(k) && !LIVE_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Stop(`wrangler.toml has settings this script does not know how to deploy: ${unknown.join(", ")}. Add them to scripts/deploy-live.ts first.`);
  }

  const added: Binding[] = [];
  for (const extra of optionalBindings(env)) {
    const live = bindings.find((b) => b.name === extra.name);
    if (!live) added.push(extra);
    else if (lostBindings([extra], [live], script).length > 0) {
      throw new Stop(`Build variable for ${extra.name} points somewhere other than the live binding. Remove the build variable to keep the live one.`);
    }
  }
  const objects: Binding[] = [];
  for (const object of own) {
    const live = bindings.find((b) => b.name === object.name);
    if (!live) objects.push(object);
    else if (lostBindings([object], [live], script).length > 0) throw new Stop(`The live binding ${object.name} is not the Durable Object wrangler.toml declares under that name.`);
  }
  // No rollback goes past a deploy that creates an object, so that one deploy must not also move the work to it.
  const startsOff = objects.some((o) => o.name === "MEMORY_ENGINE") && !bindings.some((b) => b.name === SWITCH);
  const expected = [...bindings, ...(startsOff ? [{ name: SWITCH, type: "plain_text", text: "off" }] : []), ...added, ...objects];

  // The Worker's own checks: placeholders, missing vars and missing secrets, reported by name only.
  const settingsByName: Record<string, string> = {};
  for (const b of expected) {
    if (b.type === "plain_text" && typeof b.text === "string") settingsByName[b.name] = b.text;
    if (SECRET_TYPES.has(b.type)) settingsByName[b.name] = "set";
  }
  const problems: string[] = [];
  const checked = loadConfig(settingsByName as ConfigInput);
  if (!checked.ok) problems.push(...checked.problems);
  for (const name of SECRETS) {
    if (bindings.some((b) => b.name === name && !SECRET_TYPES.has(b.type))) problems.push(`${name} is a plain-text var on the live Worker; it must be a secret`);
  }
  if (!bindings.some((b) => b.name === "OAUTH_KV" && b.type === "kv_namespace")) problems.push("OAUTH_KV is not bound to a KV namespace");

  if (typeof subdomain.enabled !== "boolean") throw new Stop("Cloudflare API: the workers.dev setting came back in a form this script does not know.");
  const config: Json = {
    name: script,
    ...Object.fromEntries(CODE_KEYS.filter((k) => toml[k] !== undefined).map((k) => [k, toml[k]])),
    // Explicit, because Wrangler turns workers.dev on when a config has no routes.
    workers_dev: subdomain.enabled,
    ...(typeof subdomain.previews_enabled === "boolean" ? { preview_urls: subdomain.previews_enabled } : {}),
    ...keptSettings(settings),
    ...bindingConfig(expected, script),
  };
  for (const path of placeholders(config)) if (!path.startsWith("vars.")) problems.push(`${path} still holds a placeholder value`);
  for (const path of placeholders(config.vars, "vars")) if (!problems.some((p) => p.startsWith(`${path.slice(5)} `))) problems.push(`${path} still holds a placeholder value`);
  if (problems.length > 0) throw new Stop(`Refusing to deploy, because the result would not work:\n${problems.map((p) => `  - ${p}`).join("\n")}`);

  const names = new Set(expected.map((b) => b.name));
  const declared = [
    ...Object.keys(isObject(toml.vars) ? toml.vars : {}),
    ...["kv_namespaces", "d1_databases", "vectorize", "r2_buckets"].flatMap((k) => list(toml[k]).map((b) => String(b.binding))),
    ...(isObject(toml.ai) ? [String(toml.ai.binding)] : []),
    ...(isObject(toml.durable_objects) ? list(toml.durable_objects.bindings).map((b) => String(b.name)) : []),
  ].filter((n) => !names.has(n));
  const notes = declared.length > 0 ? [`In wrangler.toml but not on the live Worker, so left out: ${declared.join(", ")}.`] : [];
  return { config, expected, added: added.map((b) => b.name), creates: objects.map((b) => String(b.class_name)), startsOff, crons: declaredCrons(toml), notes };
}

// ---------------------------------------------------------------- Smoke test

/** One pass over the public endpoints. Returns what is wrong, without the URL or any body text. */
export async function smokeOnce(resource: string, fetchFn: Deps["fetch"]): Promise<{ problems: string[]; answered: boolean }> {
  const origin = new URL(resource).origin;
  let answered = false;
  const check = async (path: string, label: string, judge: (res: Response) => Promise<string | null>): Promise<string[]> => {
    try {
      const res = await fetchFn(origin + path, { redirect: "manual", headers: { "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) });
      answered = true;
      const problem = await judge(res);
      return problem ? [`${label}: ${problem}`] : [];
    } catch {
      return [`${label}: no usable answer`];
    }
  };
  const metadata = (fields: string[], matches: (doc: Json) => boolean) => async (res: Response) => {
    if (res.status !== 200) return `HTTP ${res.status}, expected 200`;
    const doc: unknown = await res.json();
    if (!isObject(doc) || fields.some((f) => typeof doc[f] !== "string")) return "the document is missing required fields";
    return matches(doc) ? null : "the document does not match MCP_RESOURCE";
  };
  const problems = await Promise.all([
    check("/mcp", "GET /mcp", async (res) => {
      if (res.status !== 401) return `HTTP ${res.status}, expected 401`;
      return /^Bearer\b/i.test(res.headers.get("WWW-Authenticate") ?? "") ? null : "401 without a Bearer WWW-Authenticate header";
    }),
    check("/.well-known/oauth-authorization-server", "OAuth server metadata", metadata(["issuer", "authorization_endpoint", "token_endpoint"], () => true)),
    check("/.well-known/oauth-protected-resource/mcp", "OAuth resource metadata", metadata(["resource"], (doc) => doc.resource === resource)),
    check("/", "GET /", async (res) => (res.status === 200 ? null : `HTTP ${res.status}, expected 200`)),
  ]);
  return { problems: problems.flat(), answered };
}

const SMOKE_ROUNDS = 24;
const SMOKE_PASSES = 3;
/** Workers Builds kills a build after 20 minutes, so a version that never answers must leave time for the rollback. */
const SMOKE_LIMIT_MS = 4 * 60_000;

/** Wait for a run of clean passes: a new version takes a while to reach every location, and one pass may be the old one. */
async function smoke(resource: string, deps: Deps): Promise<string[]> {
  let passes = 0;
  let problems: string[] = [];
  const end = deps.now() + SMOKE_LIMIT_MS;
  await deps.sleep(10_000);
  for (let round = 0; round < SMOKE_ROUNDS && deps.now() < end; round++) {
    if (round > 0) await deps.sleep(5_000);
    const result = await smokeOnce(resource, deps.fetch);
    problems = result.problems;
    passes = problems.length === 0 ? passes + 1 : 0;
    if (passes === SMOKE_PASSES) return [];
  }
  return problems.length > 0 ? problems : ["the checks did not stay clean for three rounds in a row"];
}

// ---------------------------------------------------------------- Deploy and roll back

function collectStrings(value: unknown, out: Set<string>): void {
  if (typeof value === "string") for (const part of [value, ...value.split(/[,\s/]+/)]) out.add(part);
  else if (typeof value === "number") out.add(String(value));
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (isObject(value)) for (const v of Object.values(value)) collectStrings(v, out);
}

/** Wrangler's error lines with every private value and anything id-shaped, URL-shaped or address-shaped removed. */
export function safeErrors(output: string, secret: readonly unknown[]): string[] {
  const values = new Set<string>();
  collectStrings(secret, values);
  const ordered = [...values].filter((v) => v.length > 1).sort((a, b) => b.length - a.length);
  return output
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((l) => /\[ERROR\]|\[code: \d+\]/.test(l))
    .slice(0, 10)
    .map((line) => {
      let safe = line.trim();
      // Before the values, so a value that is part of an address cannot leave the rest of it behind.
      safe = safe.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[hidden]").replace(/\S+@\S+/g, "[hidden]").replace(/\/accounts\/\S+/g, "[hidden]");
      safe = safe.replace(/\b[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}\b/gi, "[hidden]");
      for (const v of ordered) safe = safe.replaceAll(v, "[hidden]");
      return safe;
    });
}

const NO_WAY_BACK = 'Cloudflare does not roll a Worker back to a version from before that, so the way back is a new deploy (docs/deploy.md, "The deploy that creates the memory object").';

const SWITCH_ON = `To switch it on, open the Worker's Settings > Variables and Secrets and set ${SWITCH} to on (docs/deploy.md, "Switch to the memory object").`;

/** Put a version back to 100% and check that Cloudflare reports it active. */
async function activate(api: Api, deps: Deps, version: string, message: string, force: boolean): Promise<void> {
  await api.script("put the version back", `/deployments${force ? "?force=true" : ""}`, {
    method: "POST",
    body: { strategy: "percentage", versions: [{ version_id: version, percentage: 100 }], annotations: { "workers/message": message } },
  });
  for (let i = 0; i < 6; i++) {
    const active = await api.active();
    if (active.length === 1 && active[0]?.id === version) return;
    await deps.sleep(5_000);
  }
  throw new Stop("Cloudflare accepted the rollback but still reports another version as active.");
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** `deployed` is what was active after this run's upload, or null if that could not be read. */
async function rollBack(api: Api, deps: Deps, previous: string, deployed: ActiveVersion[] | null, crons: string[], resource: string, creates: boolean): Promise<void> {
  // If the active version cannot be read, still try: the version this run put live is known to be bad.
  const now = await api.active().catch(() => null);
  const restored = now?.length === 1 && now[0]?.id === previous;
  if (!restored && now && deployed && JSON.stringify(now) !== JSON.stringify(deployed)) {
    deps.log(`Another deployment went live during the checks (active now: ${now.map((v) => v.id).join(", ") || "none"}), so nothing was rolled back. Check the live Worker now. The version before this run was ${previous}: to go back to it, open the Worker > Deployments in the dashboard and choose Rollback.`);
    return;
  }
  try {
    if (restored) deps.log(`Version ${previous} is already active again, so there is nothing to roll back.`);
    else {
      deps.log(`Rolling back to version ${previous}.`);
      // force: this version was live minutes ago, so a change Cloudflare would normally warn about is the lesser risk.
      await activate(api, deps, previous, "deploy:live automatic rollback", true);
      deps.log(`Version ${previous} is active again at 100%.`);
    }
  } catch (err) {
    deps.log(err instanceof Stop ? err.message : "The rollback failed for an unexpected reason.");
    if (creates) deps.log(`ROLLBACK FAILED, as Cloudflare documents for a deploy that creates a Durable Object class. The live Worker may be broken. The way back is a new deploy: docs/deploy.md, "The deploy that creates the memory object".`);
    else deps.log(`ROLLBACK FAILED. The live Worker may be broken. In the Cloudflare dashboard open the Worker > Deployments, find version ${previous} and choose Rollback.`);
    return;
  }
  // Cron triggers are not part of a version, so a rollback does not undo a change to them.
  try {
    if (!sameList(await api.crons(), crons)) {
      await api.script("restore the cron triggers", "/schedules", { method: "PUT", body: crons.map((cron) => ({ cron })) });
      deps.log("The previous cron triggers are back too.");
    }
  } catch {
    deps.log("The cron triggers could not be restored: check the Worker's Settings > Triggers in the dashboard.");
  }
  const problems = await smoke(resource, deps);
  if (problems.length === 0) deps.log("The previous version answers correctly. Nothing else to do; fix the change and merge again.");
  else deps.log(`The previous version is active but the public checks still fail, so look at the Worker now:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

function resourceOf(bindings: readonly Binding[]): string {
  const value = bindings.find((b) => b.name === "MCP_RESOURCE" && b.type === "plain_text")?.text;
  if (typeof value !== "string" || !URL.canParse(value)) throw new Stop("MCP_RESOURCE is missing or not a URL, so the public checks cannot run.");
  return value;
}

type Mode = { kind: "deploy" } | { kind: "dry-run" } | { kind: "rollback"; version: string };

export function parseMode(args: readonly string[]): Mode {
  if (args.length === 0) return { kind: "deploy" };
  if (args.length === 1 && args[0] === "--dry-run") return { kind: "dry-run" };
  if (args.length === 2 && args[0] === "--rollback" && UUID.test(args[1] as string)) return { kind: "rollback", version: args[1] as string };
  throw new Stop("Usage: npm run deploy:live [-- --dry-run | -- --rollback <version id>]");
}

async function deploy(api: Api, deps: Deps, toml: Json, settings: Json, token: string, dryRun: boolean): Promise<void> {
  const { log } = deps;
  const script = String(toml.name);
  const active = await api.active();
  const [current] = active;
  if (!current) throw new Stop(`Worker ${script} has no active version to fall back to. ${SETUP_HINT}`);
  if (active.length > 1) throw new Stop("Traffic is split between versions. Finish or undo that deployment in the dashboard first, so there is one version to go back to.");

  // Keep what is live. The settings call describes the newest upload, which after a rollback is the version that was
  // rolled back. It matters only for secrets: Wrangler inherits those from the newest upload, not the active version.
  const bindings = await api.versionBindings(current.id);
  const newest = readBindings(settings.bindings);
  const isSecret = (b: Binding): boolean => SECRET_TYPES.has(b.type);
  const names = (all: Binding[]): string => all.map((b) => b.name).join(", ");
  const own = ownObjects(toml);
  const lost = bindings.filter((b) => isSecret(b) && !newest.some((n) => n.name === b.name && isSecret(n)));
  if (lost.length > 0) {
    throw new Stop(`The newest upload is not the live version and lacks secrets the live one has. Wrangler copies secrets from the newest upload, so a deploy would lose: ${names(lost)}. Set each one again with "npx wrangler versions secret put <NAME>" (it does not go live by itself), then retry.`);
  }
  const clash = bindings.filter((b) => !isSecret(b) && newest.some((n) => n.name === b.name && isSecret(n)));
  if (clash.length > 0) {
    throw new Stop(`The newest upload is not the live version and has secrets that would clash with live settings of the same name: ${names(clash)}. Remove each one with "npx wrangler versions secret delete <NAME>" (it does not go live by itself), then retry.`);
  }
  const [live, last] = [withClass(bindings, own), withClass(newest, own)];
  const drift = [...new Set([...lostBindings(live, last, script), ...lostBindings(last, live, script)])];
  if (drift.length > 0) log(`The newest upload is not the live version (different: ${drift.join(", ")}). Building on the live version.`);

  const subdomain = await api.script("read the workers.dev setting", "/subdomain");
  const plan = buildPlan({ toml, settings, bindings, subdomain: isObject(subdomain) ? subdomain : {}, env: deps.env });
  const crons = await api.crons();
  const resource = resourceOf(plan.expected);

  const named = (types: (t: string) => boolean): string => plan.expected.filter((b) => types(b.type) && !(plan.startsOff && b.name === SWITCH)).map((b) => b.name).join(", ") || "none";
  const isVar = (t: string): boolean => t === "plain_text" || t === "json";
  log(`Keeping vars: ${named(isVar)}`);
  log(`Keeping secrets: ${named((t) => SECRET_TYPES.has(t))}`);
  log(`Bindings: ${named((t) => !isVar(t) && !SECRET_TYPES.has(t))}`);
  if (plan.added.length > 0) log(`New bindings from build variables: ${plan.added.join(", ")}`);
  if (plan.crons) log(`Cron triggers: ${plan.crons.join(", ") || "none"}`);
  for (const note of plan.notes) log(note);
  const creates = plan.creates.length > 0;
  if (creates) log(`This deploy creates the Durable Object class ${plan.creates.join(", ")}. ${NO_WAY_BACK}`);
  if (plan.startsOff) log(`The object starts switched off, so this deploy sends it no work: ${SWITCH} is set to off. ${SWITCH_ON}`);

  const before = await smokeOnce(resource, deps.fetch);
  if (!before.answered) throw new Stop("The public URL cannot be reached from here, so a deploy could not be checked. Nothing was deployed.");
  if (before.problems.length > 0) log(`Before the deploy the live Worker already fails: ${before.problems.join("; ")}`);

  const sha = deps.env.WORKERS_CI_COMMIT_SHA ?? "";
  const args = ["deploy", "--config", CONFIG_FILE];
  if (dryRun) args.push("--dry-run", "--outdir", ".wrangler/deploy-live");
  else args.push("--message", `deploy:live ${/^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 7) : "by hand"}`);
  let run: { code: number; output: string };
  try {
    deps.writeConfig(JSON.stringify(plan.config, null, 2));
    log(dryRun ? "Bundling only (--dry-run)." : `Active version before the deploy: ${current.id}. Deploying.`);
    // A runner that cannot even start counts as a failed deploy, so the check of the active version below still runs.
    run = await deps.runWrangler(args, { ...deps.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: api.accountId, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" }).catch(() => ({ code: 1, output: "" }));
  } finally {
    deps.removeConfig();
  }
  if (run.code !== 0) {
    log(`Wrangler failed (exit ${run.code}). Its full output is not shown, because it can hold private values.`);
    const values = plan.expected.map(({ name: _name, type: _type, ...rest }) => rest);
    for (const line of safeErrors(run.output, [values, api.accountId, token])) log(`  ${line}`);
  }
  if (dryRun) {
    if (run.code !== 0) throw new Stop("Dry run failed.");
    log("Dry run passed. Nothing was changed.");
    return;
  }

  // From here on the live Worker may have changed, so every failure ends in a rollback.
  let failure: string | null = null;
  let deployed: ActiveVersion[] | null = null;
  // This deploy cannot be rolled back, so a missing trigger next to a Worker that answers is reported as just that.
  let noTrigger: string | null = null;
  try {
    let now = await api.active();
    for (let i = 0; i < 6 && run.code === 0 && now[0]?.id === current.id; i++) {
      await deps.sleep(5_000);
      now = await api.active();
    }
    deployed = now;
    if (now.length === 1 && now[0]?.id === current.id) {
      if (!sameList(await api.crons(), crons)) failure = "the cron triggers changed but the version did not";
      else throw new Stop("No new version went live. The previous version is still active, so there is nothing to roll back.");
    } else if (run.code !== 0 && !creates) failure = "Wrangler failed after the new version went live";
    else if (now.length !== 1 || !now[0]) failure = "the new version did not take all of the traffic";
    else {
      log(`New version: ${now[0].id}. Checking its settings and the public URL.`);
      const lost = lostBindings(plan.expected, withClass(await api.versionBindings(now[0].id), own), script);
      if (lost.length > 0) failure = `the new version lost or changed: ${lost.join(", ")}`;
      else {
        // Triggers are not part of a version. Wrangler sets them right after the upload; make sure of it.
        if (plan.crons && !sameList(await api.crons(), plan.crons)) {
          try {
            await api.script("create the cron triggers", "/schedules", { method: "PUT", body: plan.crons.map((cron) => ({ cron })) });
          } catch (err) {
            if (!creates || !(err instanceof Stop)) throw err;
            noTrigger = err.message;
          }
        }
        const problems = await smoke(resource, deps);
        if (problems.length > 0) failure = `the public checks failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`;
        else if (run.code !== 0 && noTrigger === null) failure = "Wrangler failed after the new version went live, although the version answers correctly";
      }
    }
  } catch (err) {
    if (err instanceof Stop && err.message.startsWith("No new version")) throw err;
    failure = err instanceof Stop ? err.message : "the checks stopped for an unexpected reason";
  }
  if (failure !== null) {
    log(`The deploy is not good: ${failure}`);
    await rollBack(api, deps, current.id, deployed, crons, resource, creates);
    throw new Stop("Deploy failed.");
  }
  if (noTrigger !== null) {
    throw new Stop(
      `The new version is live, has all its settings and answers correctly. Only the cron trigger is missing: ${noTrigger}\n` +
        `Without it the nightly tidy does not run; everything else works. Nothing was rolled back. Add ${plan.crons?.map((c) => `"${c}"`).join(", ")} under Settings > Triggers > Cron Triggers of the Worker, or let the build's API token edit Workers Scripts and deploy again.${plan.startsOff ? ` ${SWITCH_ON}` : ""}`,
    );
  }
  if (creates) log(`Deployed and checked. ${NO_WAY_BACK} Later deploys can be rolled back to this one.${plan.startsOff ? ` ${SWITCH_ON}` : ""}`);
  else log(`Deployed and checked. To undo it: Worker > Deployments in the dashboard, or npm run deploy:live -- --rollback ${current.id}`);
}

async function manualRollback(api: Api, deps: Deps, version: string): Promise<void> {
  const active = await api.active();
  if (active.length === 1 && active[0]?.id === version) {
    deps.log(`Version ${version} is already active at 100%.`);
    return;
  }
  const target = await api.versionBindings(version);
  const resource = resourceOf(target);
  try {
    await activate(api, deps, version, "deploy:live --rollback", false);
  } catch (err) {
    const has = (all: readonly Binding[]): boolean => all.some((b) => b.name === "MEMORY_ENGINE");
    const live = active[0] ? await api.versionBindings(active[0].id).catch(() => []) : [];
    if (err instanceof Stop && has(live) && !has(target)) throw new Stop(`${err.message}\nVersion ${version} is from before the memory object was created. ${NO_WAY_BACK}`);
    throw err;
  }
  deps.log(`Version ${version} is active at 100%. Cron triggers are not part of a version: check them under Settings > Triggers.`);
  const problems = await smoke(resource, deps);
  if (problems.length > 0) throw new Stop(`The rollback worked but the public checks fail:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  deps.log("The public checks pass.");
}

/** Run one command and return the exit code. */
export async function main(args: readonly string[], deps: Deps): Promise<number> {
  const { env, log } = deps;
  try {
    const mode = parseMode(args);
    if (env.WORKERS_CI && env.WORKERS_CI_BRANCH !== "main") {
      throw new Stop("Refusing to run: in Workers Builds only the main branch may deploy. Turn off builds for other branches (docs/deploy.md).");
    }
    const token = env.CLOUDFLARE_API_TOKEN ?? env.CF_API_TOKEN;
    if (!token) {
      throw new Stop("No Cloudflare API token in the environment. Workers Builds is expected to provide CLOUDFLARE_API_TOKEN: check Settings > Builds > API token (docs/deploy.md).");
    }
    const toml = await deps.readToml();
    if (typeof toml.name !== "string" || !/^[a-z0-9_][a-z0-9-_]*$/.test(toml.name)) throw new Stop("wrangler.toml has no usable Worker name.");
    if (env.WRANGLER_CI_OVERRIDE_NAME && env.WRANGLER_CI_OVERRIDE_NAME !== toml.name) {
      throw new Stop(`This build is connected to a different Worker. Connect the repo to the Worker named ${toml.name}.`);
    }
    const api = new Api(deps, token);
    const settings = await api.connect(toml.name);
    if (mode.kind === "rollback") await manualRollback(api, deps, mode.version);
    else await deploy(api, deps, toml, settings, token, mode.kind === "dry-run");
    return 0;
  } catch (err) {
    // An unexpected error's message could hold a URL or a value, so only its kind is printed.
    log(err instanceof Stop ? err.message : `Unexpected ${err instanceof Error ? err.name : "error"} in deploy:live. Details are hidden because build logs may be shared.`);
    return 1;
  }
}

function realDeps(): Deps {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const configPath = join(root, CONFIG_FILE);
  return {
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    readToml: async () => {
      const { experimental_readRawConfig } = await import("wrangler");
      return experimental_readRawConfig({ config: join(root, "wrangler.toml") }).rawConfig as Json;
    },
    writeConfig: (content) => {
      rmSync(configPath, { force: true });
      writeFileSync(configPath, content, { mode: 0o600 });
    },
    removeConfig: () => rmSync(configPath, { force: true }),
    runWrangler: (args, env) =>
      new Promise((done, fail) => {
        const bin = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin", "wrangler.js");
        const child = spawn(process.execPath, [bin, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.on("error", fail);
        child.on("close", (code) => done({ code: code ?? 1, output }));
      }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => performance.now(),
    log: (line) => console.log(line),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), realDeps());
}
