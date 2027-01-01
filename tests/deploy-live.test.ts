// Safe deploys from Workers Builds (scripts/deploy-live.ts) and the guard on a bare `wrangler deploy`.
// The Cloudflare API, the public Worker and Wrangler are all faked. Invented data only.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { experimental_readRawConfig } from "wrangler";
import { CONFIG_FILE, lostBindings, main, safeErrors, type Binding, type Deps } from "../scripts/deploy-live.ts";
import { refusal, warning, type GuardInput } from "../scripts/guard-deploy.ts";

type Json = Record<string, unknown>;

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const NEXT = "55555555-5555-4555-8555-555555555555";
const OLDER = "33333333-3333-4333-8333-333333333333";
const DB = "44444444-4444-4444-8444-444444444444";
const ACCOUNT = "ac".repeat(16);
const KV = "0f".repeat(16);
const KV2 = "1e".repeat(16);
const TOKEN = ["synthetic", "build", "token"].join("-");
const HOST = "memory.snoozly.example";
const RESOURCE = `https://${HOST}/mcp`;

const variable = (name: string, value: string): Binding => ({ name, type: "plain_text", text: value });
const secret = (name: string): Binding => ({ name, type: "secret_text" });
const SECRET_NAMES = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "MEMORY_GITHUB_TOKEN"];

const v1 = (): Binding[] => [
  variable("MCP_RESOURCE", RESOURCE),
  variable("ALLOWED_GITHUB_IDS", "900100200"),
  variable("ALLOWED_REDIRECT_HOSTS", "claude.ai,agents.snoozly.example"),
  variable("MEMORY_REPO", "snoozly-ltd/pillow-notes"),
  variable("MEMORY_BRANCH", "main"),
  { name: "OAUTH_KV", type: "kv_namespace", namespace_id: KV },
  ...SECRET_NAMES.map(secret),
];

const ENGINE: Binding = { name: "MEMORY_ENGINE", type: "durable_object_namespace", class_name: "MemoryEngine", namespace_id: "n" };

const tracked = (): Json => experimental_readRawConfig({ config: "wrangler.toml" }).rawConfig as Json;

interface World {
  /** Bindings of the live version. */
  bindings: Binding[];
  /** Bindings of the version before it, when they differ. */
  olderBindings?: Binding[];
  settings: Json;
  subdomain: Json;
  crons: string[];
  toml: Json;
  env: Record<string, string | undefined>;
  exists: boolean;
  active: { version_id: string; percentage: number }[];
  /** What the public URL does for a version. */
  healthy: (version: string) => boolean;
  /** Whether the public URL never answers for a version. */
  hangs: (version: string) => boolean;
  reachable: boolean;
  /** newCrons: what Cloudflare has after the upload; without it, the triggers in the config, as Wrangler does. */
  wrangler: { code: number; output: string; goesLive: boolean; newBindings?: (sent: Binding[]) => Binding[]; newCrons?: string[] };
  rollbackStatus: number;
  /** HTTP status of a write to the cron triggers. */
  cronStatus: number;
}

/** Turn a generated config back into API bindings, as Cloudflare would after the upload. */
function applied(config: Json, live: Binding[]): Binding[] {
  const rows = (v: unknown): Json[] => (v ?? []) as Json[];
  return [
    ...Object.entries(config.vars as Json).map(([name, v]) => (typeof v === "string" ? variable(name, v) : { name, type: "json", json: v })),
    ...rows(config.kv_namespaces).map((b) => ({ name: String(b.binding), type: "kv_namespace", namespace_id: b.id })),
    ...rows(config.d1_databases).map((b) => ({ name: String(b.binding), type: "d1", database_id: b.database_id, id: b.database_id })),
    ...rows(config.vectorize).map((b) => ({ name: String(b.binding), type: "vectorize", index_name: b.index_name })),
    ...rows(config.r2_buckets).map(({ binding, ...b }) => ({ name: String(binding), type: "r2_bucket", ...b })),
    ...rows((config.durable_objects as Json | undefined)?.bindings).map(({ name, ...b }) => ({ name: String(name), type: "durable_object_namespace", namespace_id: "n", ...b })),
    ...rows(config.ratelimits).map(({ name, ...b }) => ({ name: String(name), type: "ratelimit", ...b })),
    ...(config.ai ? [{ name: String((config.ai as Json).binding), type: "ai" }] : []),
    ...live.filter((b) => b.type === "secret_text"),
  ];
}

function setup(change: Partial<World> = {}, wrangler: Partial<World["wrangler"]> = {}) {
  const w: World = {
    bindings: v1(),
    settings: {},
    subdomain: { enabled: true, previews_enabled: false },
    crons: [],
    toml: tracked(),
    env: { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main", CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
    exists: true,
    active: [{ version_id: OLD, percentage: 100 }],
    healthy: () => true,
    hangs: () => false,
    reachable: true,
    rollbackStatus: 200,
    cronStatus: 200,
    ...change,
    wrangler: { code: 0, output: "", goesLive: true, ...wrangler },
  };
  const versions = new Map<string, Binding[]>([[OLD, w.bindings], [OLDER, w.olderBindings ?? w.bindings]]);
  // Cloudflare's settings call and Wrangler's inherited secrets both follow the newest upload, live or not.
  const latest = { id: OLD };
  const clock = { now: 0 };
  let rolledBackAt: number | undefined;
  const logs: string[] = [];
  const runs: string[][] = [];
  const writes: { method: string; path: string; body: unknown }[] = [];
  let config: Json | undefined;
  let onDisk = false;

  const api = (path: string, init: RequestInit | undefined): Response => {
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    const ok = (result: unknown): Response => Response.json({ success: true, errors: [], result });
    const no = (status: number, code: number): Response =>
      Response.json({ success: false, errors: [{ code, message: `failed at /accounts/${ACCOUNT}` }], result: null }, { status });
    const method = init?.method ?? "GET";
    if (method !== "GET") writes.push({ method, path, body: JSON.parse(String(init?.body)) });
    if (path.startsWith("/accounts?")) return ok([{ id: "other-account" }, { id: ACCOUNT }]);
    const script = `/accounts/${ACCOUNT}/workers/scripts/mcp-commonplace`;
    if (!w.exists || !path.startsWith(script)) return no(404, 10007);
    const rest = path.slice(script.length);
    if (rest === "/settings") return ok({ bindings: versions.get(latest.id), ...w.settings });
    if (rest === "/subdomain") return ok(w.subdomain);
    if (rest === "/schedules") {
      if (method === "PUT" && w.cronStatus !== 200) return no(w.cronStatus, 10100);
      if (method === "PUT") w.crons = (JSON.parse(String(init?.body)) as { cron: string }[]).map((c) => c.cron);
      return ok({ schedules: w.crons.map((cron) => ({ cron })) });
    }
    if (rest.startsWith("/deployments")) {
      if (method === "POST") {
        rolledBackAt = clock.now;
        if (w.rollbackStatus !== 200) return no(w.rollbackStatus, 10220);
        w.active = (JSON.parse(String(init?.body)) as { versions: World["active"] }).versions;
      }
      return ok({ deployments: [{ versions: w.active }, { versions: [{ version_id: OLDER, percentage: 100 }] }] });
    }
    const version = versions.get(rest.replace("/versions/", ""));
    return version ? ok({ resources: { bindings: version } }) : no(404, 10007);
  };

  const site = async (url: URL): Promise<Response> => {
    if (!w.reachable) throw new TypeError(`getaddrinfo ENOTFOUND ${HOST}`);
    if (w.hangs(w.active[0]?.version_id ?? "")) {
      const until = clock.now + 10_000;
      await Promise.resolve();
      clock.now = Math.max(clock.now, until);
      throw new DOMException("timed out", "TimeoutError");
    }
    if (!w.healthy(w.active[0]?.version_id ?? "")) return new Response("broken", { status: 500 });
    switch (url.pathname) {
      case "/mcp":
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="OAuth"' } });
      case "/.well-known/oauth-authorization-server":
        return Response.json({ issuer: url.origin, authorization_endpoint: `${url.origin}/authorize`, token_endpoint: `${url.origin}/oauth/token` });
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: RESOURCE });
      default:
        return new Response("hello");
    }
  };

  const deps: Deps = {
    env: w.env,
    fetch: async (url, init) => {
      const target = new URL(url);
      return target.host === "api.cloudflare.com" ? api(url.split("/client/v4")[1] as string, init) : site(target);
    },
    readToml: async () => w.toml,
    writeConfig: (text) => {
      config = JSON.parse(text) as Json;
      onDisk = true;
    },
    removeConfig: () => {
      onDisk = false;
    },
    runWrangler: async (args) => {
      expect(onDisk).toBe(true);
      runs.push(args);
      if (!args.includes("--dry-run") && w.wrangler.goesLive) {
        const id = versions.has(NEW) ? NEXT : NEW;
        const sent = applied(config as Json, versions.get(latest.id) as Binding[]);
        versions.set(id, w.wrangler.newBindings?.(sent) ?? sent);
        latest.id = id;
        w.active = [{ version_id: id, percentage: 100 }];
        w.crons = w.wrangler.newCrons ?? ((config as Json).triggers as { crons: string[] } | undefined)?.crons ?? w.crons;
      }
      return w.wrangler;
    },
    sleep: async (ms) => {
      clock.now += ms;
    },
    now: () => clock.now,
    log: (line) => logs.push(line),
  };

  return {
    w,
    runs,
    writes,
    config: () => config,
    rolledBackAt: () => rolledBackAt,
    async run(...args: string[]) {
      logs.length = 0;
      const code = await main(args, deps);
      const out = logs.join("\n");
      expect(onDisk).toBe(false);
      // Names only, whatever happened.
      for (const value of [TOKEN, ACCOUNT, KV, KV2, DB, HOST, "900100200", "snoozly-ltd", "pillow-notes", "agents.snoozly"]) expect(out).not.toContain(value);
      return { code, out };
    },
  };
}

describe("lostBindings", () => {
  it("counts a rate limiter with another limit as lost", () => {
    const limiter = (limit: number): Binding => ({ name: "AUTH_RATE_LIMITER", type: "ratelimit", namespace_id: "1001", simple: { limit, period: 60 } });
    expect(lostBindings([limiter(20)], [{ ...limiter(20), simple: { period: 60, limit: 20 } }], "mcp-commonplace")).toEqual([]);
    expect(lostBindings([limiter(20)], [limiter(5)], "mcp-commonplace")).toEqual(["AUTH_RATE_LIMITER"]);
  });
});

describe("deploy:live", () => {
  it("keeps every live setting and takes the code settings from wrangler.toml", async () => {
    const t = setup({
      settings: { limits: { cpu_ms: 50 }, placement: { mode: "smart", last_analyzed_at: "x" }, logpush: true },
      bindings: [
        ...v1(),
        { name: "FLAGS", type: "json", json: { b: 1, a: [2] } },
        { name: "RUNS_DB", type: "d1", id: DB },
        { name: "INDEX_KV", type: "kv_namespace", namespace_id: KV2 },
        { name: "VECTORIZE", type: "vectorize", index_name: "pillow-index" },
        { name: "AI", type: "ai" },
        { name: "FILES", type: "r2_bucket", bucket_name: "pillow-files", jurisdiction: "eu" },
        { name: "ROOM", type: "durable_object_namespace", class_name: "Room", script_name: "mcp-commonplace", namespace_id: "n" },
        { name: "AUTH_RATE_LIMITER", type: "ratelimit", namespace_id: "1001", simple: { limit: 20, period: 60 } },
      ],
    });
    t.w.toml.ratelimits = [{ name: "AUTH_RATE_LIMITER", namespace_id: "1001", simple: { limit: 5, period: 10 } }];
    t.w.toml.triggers = { crons: ["7 3 * * *"] };
    const { code, out } = await t.run();
    expect(out).toContain("Deployed and checked");
    expect(code).toBe(0);
    expect(t.runs).toEqual([["deploy", "--config", CONFIG_FILE, "--message", "deploy:live by hand"]]);
    expect(t.writes).toEqual([]);
    expect(t.config()).toEqual({
      name: "mcp-commonplace",
      main: "src/worker/index.ts",
      compatibility_date: t.w.toml.compatibility_date,
      compatibility_flags: ["nodejs_compat"],
      observability: { enabled: true },
      triggers: { crons: ["7 3 * * *"] },
      workers_dev: true,
      preview_urls: false,
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
      logpush: true,
      vars: {
        MCP_RESOURCE: RESOURCE,
        ALLOWED_GITHUB_IDS: "900100200",
        ALLOWED_REDIRECT_HOSTS: "claude.ai,agents.snoozly.example",
        MEMORY_REPO: "snoozly-ltd/pillow-notes",
        MEMORY_BRANCH: "main",
        FLAGS: { b: 1, a: [2] },
        USE_MEMORY_ENGINE: "off",
      },
      kv_namespaces: [{ binding: "OAUTH_KV", id: KV }, { binding: "INDEX_KV", id: KV2 }],
      d1_databases: [{ binding: "RUNS_DB", database_id: DB }],
      vectorize: [{ binding: "VECTORIZE", index_name: "pillow-index" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "pillow-files", jurisdiction: "eu" }],
      durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }, { name: "MEMORY_ENGINE", class_name: "MemoryEngine" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["MemoryEngine"] }],
      ratelimits: [{ name: "AUTH_RATE_LIMITER", namespace_id: "1001", simple: { limit: 20, period: 60 } }],
      ai: { binding: "AI" },
    });
  });

  it("creates the nightly cron trigger, also when Wrangler left it out, and changes nothing that is right", async () => {
    const nightly = (tracked().triggers as { crons: string[] }).crons;
    expect(nightly).toHaveLength(1);
    const t = setup();
    expect((await t.run()).out).toContain(`Cron triggers: ${nightly[0]}`);
    expect(t.w.crons).toEqual(nightly);
    expect(t.writes).toEqual([]);
    const left = setup({}, { newCrons: [] });
    expect((await left.run()).code).toBe(0);
    expect(left.w.crons).toEqual(nightly);
    // No [triggers] in the code: whatever the live Worker has stays.
    const none = setup({ crons: ["1 1 * * *"] });
    delete none.w.toml.triggers;
    expect((await none.run()).code).toBe(0);
    expect(none.w.crons).toEqual(["1 1 * * *"]);
    expect(none.writes).toEqual([]);
  });

  describe("with the memory object", () => {
    it("creates the class on the first deploy, says there is no way back past it, and keeps it afterwards", async () => {
      const t = setup();
      const first = await t.run();
      expect(first.code).toBe(0);
      expect(first.out).toContain("creates the Durable Object class MemoryEngine");
      expect(first.out).not.toContain("--rollback");
      expect(t.config()).toMatchObject({
        durable_objects: { bindings: [{ name: "MEMORY_ENGINE", class_name: "MemoryEngine" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["MemoryEngine"] }],
      });
      const second = await t.run();
      expect(second.code).toBe(0);
      expect(second.out).not.toContain("creates the Durable Object class");
      expect(second.out).toContain(`--rollback ${NEW}`);
      expect(t.config()).toMatchObject({ durable_objects: { bindings: [{ name: "MEMORY_ENGINE", class_name: "MemoryEngine" }] } });
    });

    it("starts with the object off when it creates it, says how to switch it on, and leaves the switch alone afterwards", async () => {
      const t = setup();
      const first = await t.run();
      expect(t.config()?.vars).toMatchObject({ USE_MEMORY_ENGINE: "off" });
      expect(first.out).toMatch(/starts switched off[^]*Variables and Secrets[^]*USE_MEMORY_ENGINE to on/);
      expect(first.out).toMatch(/Keeping vars: (?!.*USE_MEMORY_ENGINE)/);
      const second = await t.run();
      expect(second.out).not.toContain("switched off");
      expect(t.config()?.vars).toMatchObject({ USE_MEMORY_ENGINE: "off" });
    });

    it("sets no switch where the object exists already, and keeps one the owner set before the object", async () => {
      const on = setup({ bindings: [...v1(), ENGINE] });
      expect((await on.run()).out).not.toContain("switched off");
      expect(on.config()?.vars).not.toHaveProperty("USE_MEMORY_ENGINE");
      const set = setup({ bindings: [...v1(), variable("USE_MEMORY_ENGINE", "on")] });
      expect((await set.run()).out).not.toContain("switched off");
      expect(set.config()?.vars).toMatchObject({ USE_MEMORY_ENGINE: "on" });
    });

    it("fails a first deploy that lost the switch", async () => {
      const t = setup({}, { newBindings: (sent) => sent.filter((b) => b.name !== "USE_MEMORY_ENGINE") });
      expect((await t.run()).out).toContain("lost or changed: USE_MEMORY_ENGINE");
    });

    it("explains a refused --rollback to before the object, and only that one", async () => {
      const past = await setup({ bindings: [...v1(), ENGINE], olderBindings: v1(), rollbackStatus: 400 }).run("--rollback", OLDER);
      expect(past.code).toBe(1);
      expect(past.out).toMatch(/HTTP 400, code 10220[^]*from before the memory object[^]*docs\/deploy\.md/);
      const other = await setup({ bindings: [...v1(), ENGINE], rollbackStatus: 400 }).run("--rollback", OLDER);
      expect(other.out).not.toContain("memory object");
    });

    it("keeps a switch set on the live Worker", async () => {
      const t = setup({ bindings: [...v1(), ENGINE, variable("USE_MEMORY_ENGINE", "off")] });
      expect((await t.run()).code).toBe(0);
      expect(t.config()?.vars).toMatchObject({ USE_MEMORY_ENGINE: "off" });
    });

    it("accepts a live binding that comes back without its class name", async () => {
      const bare = { ...ENGINE };
      delete bare.class_name;
      const t = setup({ bindings: [...v1(), bare] }, { newBindings: (sent) => sent.map((b) => (b.name === "MEMORY_ENGINE" ? (bare) : b)) });
      const { code, out } = await t.run();
      expect(out).not.toContain("creates the Durable Object class");
      expect(code).toBe(0);
    });

    it("points at a new deploy when the first one is bad and Cloudflare refuses the rollback", async () => {
      const t = setup({ healthy: (v) => v !== NEW, rollbackStatus: 400 });
      const { code, out } = await t.run();
      expect(code).toBe(1);
      expect(out).toMatch(/ROLLBACK FAILED[^]*new deploy: docs\/deploy\.md/);
    });

    it("fails a deploy that lost the binding", async () => {
      const t = setup({ bindings: [...v1(), ENGINE] }, { newBindings: (sent) => sent.filter((b) => b.name !== "MEMORY_ENGINE") });
      expect((await t.run()).out).toContain("lost or changed: MEMORY_ENGINE");
      expect(t.w.active[0]?.version_id).toBe(OLD);
    });
  });

  it("understands the tracked wrangler.toml as it is today", async () => {
    expect((await setup().run("--dry-run")).code).toBe(0);
  });

  it("does not turn workers.dev back on for a Worker that has it off", async () => {
    const t = setup({ subdomain: { enabled: false, previews_enabled: false } });
    await t.run();
    expect(t.config()).toMatchObject({ workers_dev: false, preview_urls: false });
  });

  it("adds new resources named by build variables", async () => {
    const t = setup();
    Object.assign(t.w.env, { RUNS_DB_ID: DB, INDEX_KV_ID: KV2, VECTORIZE_INDEX: "pillow-index", ENABLE_AI: "true", FILES_BUCKET: "pillow-files" });
    const { code, out } = await t.run();
    expect(code).toBe(0);
    expect(out).toContain("New bindings from build variables: RUNS_DB, INDEX_KV, VECTORIZE, FILES, AI");
    expect(t.config()).toMatchObject({ d1_databases: [{ binding: "RUNS_DB", database_id: DB }], ai: { binding: "AI" } });
  });

  it("deploys again after an automatic rollback, with or without the build variable", async () => {
    for (const again of [true, false]) {
      const t = setup({ healthy: (v) => v !== NEW });
      t.w.env.INDEX_KV_ID = KV2;
      expect((await t.run()).code).toBe(1);
      expect(t.w.active[0]?.version_id).toBe(OLD);
      if (!again) delete t.w.env.INDEX_KV_ID;
      const { code, out } = await t.run();
      expect(out).toMatch(/newest upload is not the live version \(different: .*\bINDEX_KV\b/);
      expect(code).toBe(0);
      expect(t.w.active[0]?.version_id).toBe(NEXT);
      expect(JSON.stringify(t.config()).includes(KV2)).toBe(again);
    }
  });

  it("deploys again after --rollback, from the settings of the version now live", async () => {
    const t = setup();
    t.w.env.INDEX_KV_ID = KV2;
    expect((await t.run()).code).toBe(0);
    delete t.w.env.INDEX_KV_ID;
    expect((await t.run("--rollback", OLD)).code).toBe(0);
    expect((await t.run()).code).toBe(0);
    expect(t.config()).toMatchObject({ kv_namespaces: [{ binding: "OAUTH_KV", id: KV }] });
  });

  it("ignores vars of an upload that never went live", async () => {
    const t = setup({ settings: { bindings: [...v1(), variable("EXTRA", "1")] } });
    expect((await t.run()).code).toBe(0);
    expect(t.config()?.vars).not.toHaveProperty("EXTRA");
  });

  it("finds the account itself when the build does not name one", async () => {
    const t = setup();
    delete t.w.env.CLOUDFLARE_ACCOUNT_ID;
    expect((await t.run()).code).toBe(0);
  });

  it("changes nothing with --dry-run", async () => {
    const t = setup();
    const { code, out } = await t.run("--dry-run");
    expect(code).toBe(0);
    expect(out).toContain("Nothing was changed");
    expect(t.runs[0]).toContain("--dry-run");
    expect(t.writes).toEqual([]);
  });

  it("fails a dry run whose bundle fails", async () => {
    expect((await setup({}, { code: 1 }).run("--dry-run")).code).toBe(1);
  });
});

describe("deploy:live refuses, before running Wrangler,", () => {
  const without = (name: string): Binding[] => v1().filter((b) => b.name !== name);
  const cases: [string, Partial<World>, RegExp][] = [
    ["another branch", { env: { WORKERS_CI: "1", WORKERS_CI_BRANCH: "feature", CLOUDFLARE_API_TOKEN: TOKEN } }, /only the main branch/],
    ["an unknown branch in Workers Builds", { env: { WORKERS_CI: "1", CLOUDFLARE_API_TOKEN: TOKEN } }, /only the main branch/],
    ["no token", { env: {} }, /No Cloudflare API token/],
    ["a build connected to another Worker", { env: { CLOUDFLARE_API_TOKEN: TOKEN, WRANGLER_CI_OVERRIDE_NAME: "pillow-shop" } }, /different Worker/],
    ["a Worker that does not exist yet", { exists: false }, /no live Worker[^]*scripts\/setup\.sh/],
    ["a Worker with no active version", { active: [] }, /no active version/],
    ["split traffic", { active: [{ version_id: OLD, percentage: 50 }, { version_id: OLDER, percentage: 50 }] }, /split between versions/],
    ["a live placeholder", { bindings: [...without("MEMORY_REPO"), variable("MEMORY_REPO", "<owner>/<private-memory-repo>")] }, /MEMORY_REPO still holds a placeholder/],
    ["a live placeholder in a var the Worker does not check", { bindings: [...v1(), variable("NOTE", "<your-note>")] }, /vars\.NOTE still holds a placeholder/],
    ["a missing var", { bindings: without("MCP_RESOURCE") }, /MCP_RESOURCE is not set/],
    ["a missing secret", { bindings: without("MEMORY_GITHUB_TOKEN") }, /MEMORY_GITHUB_TOKEN is not set/],
    ["a secret held as a plain var", { bindings: [...without("GITHUB_CLIENT_SECRET"), variable("GITHUB_CLIENT_SECRET", "x")] }, /GITHUB_CLIENT_SECRET is a plain-text var/],
    ["no OAuth storage", { bindings: without("OAUTH_KV") }, /OAUTH_KV is not bound/],
    ["a binding type it cannot keep", { bindings: [...v1(), { name: "MAIL", type: "send_email" }] }, /MAIL has type send_email/],
    ["a rate limiter without its limit", { bindings: [...v1(), { name: "MCP_RATE_LIMITER", type: "ratelimit", namespace_id: "1002" }] }, /MCP_RATE_LIMITER \(ratelimit\) came back without its limit/],
    ["a binding without its id", { bindings: [...v1(), { name: "RUNS_DB", type: "d1" }] }, /RUNS_DB \(d1\) came back without its database_id/],
    ["a placement it cannot keep", { settings: { placement: { mode: "targeted", target: [] } } }, /placement setting/],
    ["a newest upload without a live secret", { settings: { bindings: without("MEMORY_GITHUB_TOKEN") } }, /would lose: MEMORY_GITHUB_TOKEN[^]*versions secret put/],
    ["a newest upload with a secret named like a live var", { settings: { bindings: [...without("MEMORY_BRANCH"), secret("MEMORY_BRANCH")] } }, /would clash[^]*MEMORY_BRANCH[^]*versions secret delete/],
    ["a wrangler.toml setting it does not know", { toml: { ...tracked(), queues: {} } }, /does not know how to deploy: queues/],
    ["a class no migration creates", { toml: { ...tracked(), migrations: [] } }, /no migration creates/],
    ["another object under the name", { bindings: [...v1(), { name: "MEMORY_ENGINE", type: "durable_object_namespace", class_name: "Room" }] }, /not the Durable Object wrangler\.toml declares/],
    ["an unreachable public URL", { reachable: false }, /cannot be reached from here/],
  ];
  it.each(cases)("%s", async (_name, change, message) => {
    const t = setup(change);
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toMatch(message);
    expect(t.runs).toEqual([]);
    expect(t.writes).toEqual([]);
  });

  it.each([
    ["RUNS_DB_ID", "<runs-db-id>"],
    ["INDEX_KV_ID", "nope"],
    ["VECTORIZE_INDEX", "a b"],
    ["FILES_BUCKET", "Not A Bucket"],
    ["ENABLE_AI", "maybe"],
  ])("a malformed build variable %s", async (name, value) => {
    const t = setup();
    t.w.env[name] = value;
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain(`Build variable ${name}`);
    expect(out).not.toContain(value);
    expect(t.runs).toEqual([]);
  });

  it("a build variable that would repoint a live binding", async () => {
    const t = setup({ bindings: [...v1(), { name: "INDEX_KV", type: "kv_namespace", namespace_id: KV }] });
    t.w.env.INDEX_KV_ID = KV2;
    expect((await t.run()).out).toMatch(/INDEX_KV points somewhere other than the live binding/);
    expect(t.runs).toEqual([]);
  });

  it("unknown arguments", async () => {
    for (const args of [["--force"], ["--rollback"], ["--rollback", "latest"]]) expect((await setup().run(...args)).out).toContain("Usage:");
  });
});

describe("deploy:live rolls back", () => {
  const rollbackTo = (version: string) => ({
    method: "POST",
    path: expect.stringContaining("/deployments") as string,
    body: expect.objectContaining({ strategy: "percentage", versions: [{ version_id: version, percentage: 100 }] }) as unknown,
  });

  it("when the new version fails the public checks", async () => {
    const t = setup({ healthy: (v) => v !== NEW });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("GET /mcp: HTTP 500, expected 401");
    expect(out).toContain(`Version ${OLD} is active again at 100%`);
    expect(out).toContain("previous version answers correctly");
    // The nightly trigger this deploy created goes too, because a version does not hold triggers.
    expect(t.writes).toEqual([rollbackTo(OLD), { method: "PUT", path: expect.stringContaining("/schedules") as string, body: [] }]);
    expect(t.w.active).toEqual([{ version_id: OLD, percentage: 100 }]);
  });

  it("when the new version lost a binding or a secret", async () => {
    for (const name of ["OAUTH_KV", "MEMORY_GITHUB_TOKEN"]) {
      const t = setup({}, { newBindings: (sent) => sent.filter((b) => b.name !== name) });
      const { code, out } = await t.run();
      expect(code).toBe(1);
      expect(out).toContain(`lost or changed: ${name}`);
      expect(t.w.active[0]?.version_id).toBe(OLD);
    }
  });

  it("when Wrangler fails after the version went live", async () => {
    const t = setup({}, { code: 1 });
    expect((await t.run()).code).toBe(1);
    expect(t.w.active[0]?.version_id).toBe(OLD);
  });

  it("and puts changed cron triggers back, which a version does not hold", async () => {
    const t = setup({ crons: ["1 1 * * *"], healthy: (v) => v !== NEW }, { newCrons: ["7 3 * * *"] });
    expect((await t.run()).out).toContain("cron triggers are back");
    expect(t.w.crons).toEqual(["1 1 * * *"]);
  });

  it("when the nightly cron trigger cannot be created", async () => {
    const t = setup({ bindings: [...v1(), ENGINE], cronStatus: 403 }, { newCrons: [] });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("could not create the cron triggers");
    expect(t.w.active[0]?.version_id).toBe(OLD);
  });

  it("but not when only the trigger is missing and this deploy cannot be undone", async () => {
    // What Wrangler does without the right to set triggers: it stops after the upload.
    for (const code of [0, 1]) {
      const t = setup({ cronStatus: 403, rollbackStatus: 400 }, { code, newCrons: [] });
      const { code: exit, out } = await t.run();
      expect(exit).toBe(1);
      expect(out).toMatch(/is live, has all its settings and answers correctly\. Only the cron trigger is missing/);
      expect(out).not.toMatch(/ROLLBACK|broken/);
      expect(t.w.active[0]?.version_id).toBe(NEW);
      expect(t.rolledBackAt()).toBeUndefined();
    }
    const broken = setup({ cronStatus: 403, rollbackStatus: 400, healthy: (v) => v !== NEW }, { code: 1, newCrons: [] });
    expect((await broken.run()).out).toContain("ROLLBACK FAILED");
  });

  it("within five minutes when the new version never answers", async () => {
    const t = setup({ hangs: (v) => v === NEW });
    expect((await t.run()).code).toBe(1);
    expect(t.w.active[0]?.version_id).toBe(OLD);
    expect(t.rolledBackAt()).toBeLessThan(5 * 60_000);
  });

  it("not over a version that someone else put live during the checks", async () => {
    const t = setup({
      healthy: (v) => {
        if (v === NEW) t.w.active = [{ version_id: OLDER, percentage: 100 }];
        return v === OLD;
      },
    });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toMatch(new RegExp(`${OLDER}[^]*nothing was rolled back[^]*${OLD}`));
    expect(t.writes).toEqual([]);
  });

  it("only as far as needed when someone already put the previous version back", async () => {
    const t = setup({
      crons: ["1 1 * * *"],
      healthy: (v) => {
        if (v === NEW) t.w.active = [{ version_id: OLD, percentage: 100 }];
        return v === OLD && t.w.crons[0] === "1 1 * * *";
      },
    });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("already active again");
    expect(t.writes.map((x) => x.method)).toEqual(["PUT"]);
  });

  it("not when Wrangler failed before anything went live", async () => {
    const output = `\u001b[31mX [ERROR]\u001b[0m KV namespace ${KV} for ${HOST} not found by owner@snoozly.example at /accounts/${ACCOUNT}/x [code: 10041]\nenv.MEMORY_REPO ("snoozly-ltd/pillow-notes")`;
    const t = setup({}, { code: 1, goesLive: false, output });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("nothing to roll back");
    expect(out).toContain("[code: 10041]");
    expect(out).not.toContain("owner@");
    expect(t.writes).toEqual([]);
  });

  it("not when Wrangler claims success but no new version is active", async () => {
    const t = setup({}, { goesLive: false });
    expect(await t.run()).toMatchObject({ code: 1, out: expect.stringContaining("No new version went live") as string });
    expect(t.writes).toEqual([]);
  });

  it("and says exactly what to do when the rollback itself fails", async () => {
    const t = setup({ bindings: [...v1(), ENGINE], healthy: (v) => v !== NEW, rollbackStatus: 400 });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("HTTP 400, code 10220");
    expect(out).toMatch(new RegExp(`ROLLBACK FAILED[^]*Deployments, find version ${OLD}`));
    expect(out).not.toContain("active again");
  });

  it("and says so when the previous version fails the checks too", async () => {
    const t = setup({ healthy: () => false });
    const { code, out } = await t.run();
    expect(code).toBe(1);
    expect(out).toContain("Before the deploy the live Worker already fails");
    expect(out).toContain("public checks still fail");
  });
});

describe("deploy:live --rollback", () => {
  it("puts the named version back without running Wrangler", async () => {
    const t = setup();
    const { code, out } = await t.run("--rollback", OLDER);
    expect(code).toBe(0);
    expect(out).toContain(`Version ${OLDER} is active at 100%`);
    expect(t.runs).toEqual([]);
    expect(t.w.active).toEqual([{ version_id: OLDER, percentage: 100 }]);
  });

  it("does nothing for the active version, and fails for an unknown one or a refused rollback", async () => {
    const same = setup();
    expect((await same.run("--rollback", OLD)).code).toBe(0);
    expect(same.writes).toEqual([]);
    expect((await setup().run("--rollback", NEW)).code).toBe(1);
    expect((await setup({ rollbackStatus: 400 }).run("--rollback", OLDER)).code).toBe(1);
  });
});

describe("safeErrors", () => {
  it("keeps the reason and drops the values", () => {
    const [line] = safeErrors(`[ERROR] Could not resolve "./x.ts" for ${HOST} (900100200)\nplain line`, [{ text: HOST }, { text: "900100200,7" }]);
    expect(line).toBe('[ERROR] Could not resolve "./x.ts" for [hidden] ([hidden])');
  });
});

describe("guard on a bare wrangler deploy", () => {
  const toml = readFileSync("wrangler.toml", "utf8");
  const guard = (over: Partial<GuardInput>): string | null =>
    refusal({ command: "deploy", argv: ["deploy"], toml, ...over });

  it("is wired into the tracked wrangler.toml", () => {
    expect(tracked().build).toEqual({ command: "node scripts/guard-deploy.ts" });
  });

  it("stops deploys and uploads of the placeholder file", () => {
    expect(guard({})).toContain("npm run deploy:live");
    expect(guard({ command: "versions upload", argv: ["versions", "upload"] })).not.toBeNull();
    expect(guard({ argv: ["deploy", "-c", "wrangler.toml"] })).not.toBeNull();
    expect(guard({ argv: ["deploy", "--config=./wrangler.toml"] })).not.toBeNull();
  });

  it("lets dev, dry runs, other config files and a filled-in wrangler.toml through", () => {
    expect(guard({ command: "dev", argv: ["dev"] })).toBeNull();
    expect(guard({ command: undefined })).toBeNull();
    expect(guard({ argv: ["deploy", "--dry-run", "--outdir", "x"] })).toBeNull();
    for (const argv of [["-c", "wrangler.local.toml"], ["--config", "a.toml"], ["--config=a.toml"], ["-c=a.toml"]]) expect(guard({ argv: ["deploy", ...argv] })).toBeNull();
    expect(guard({ toml: toml.replace(/<[^<>]+>/g, "x") })).toBeNull();
  });

  it("warns, without stopping, when your own config has no memory object", () => {
    const own = toml.replace(/<[^<>]+>/g, "x");
    const old = own.replace(/^\[\[(durable_objects\.bindings|migrations)\]\]\n(?:[^[\n].*\n)+/gm, "");
    expect(old).not.toMatch(/^\[\[migrations/m);
    const asked: string[] = [];
    const warn = (argv: string[], text: string | null, command = "deploy") =>
      warning({ command, argv, toml }, (path) => {
        asked.push(path);
        return text;
      });
    expect(warn(["deploy", "-c", "wrangler.local.toml"], old)).toMatch(/memory_brief[^]*scripts\/setup\.sh[^]*scripts\/new-instance\.ts/);
    expect(asked).toEqual(["wrangler.local.toml"]);
    expect(warn(["deploy", "-c", "a.toml", "--dry-run"], old)).not.toBeNull();
    expect(warn(["deploy", "-c", "a.toml"], old.replace(/$/, "\n# [[durable_objects.bindings]] and [[migrations]] for MemoryEngine\n"))).not.toBeNull();
    // Half of it is no use either: the binding needs the migration that creates the class.
    expect(warn(["deploy", "-c", "a.toml"], own.replace(/^new_sqlite_classes.*$/m, ""))).not.toBeNull();
    expect(warn(["deploy", "-c", "a.toml"], own)).toBeNull();
    // Not ours to judge: the config deploy:live writes, a file that cannot be read, other commands, no -c.
    expect(warn(["deploy", "-c", "a.json"], "{}")).toBeNull();
    expect(warn(["deploy", "-c", "a.toml"], null)).toBeNull();
    expect(warn(["dev", "-c", "a.toml"], old, "dev")).toBeNull();
    expect(warn(["deploy"], old)).toBeNull();
  });

  it("stops when the arguments cannot be read, and says how to deploy your own copy", () => {
    expect(guard({ argv: null })).toContain("delete the [build] block from your copy");
    expect(guard({ argv: null, command: "dev" })).toBeNull();
  });
});
