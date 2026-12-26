# Deploy on every merge

For the owner of a Worker that is already live. Cloudflare's own GitHub integration (Workers Builds) runs `npm run deploy:live` after each merge to `main`. You connect it once in the dashboard. There is no API key to create, copy or store in GitHub.

A brand-new Worker needs its settings first: run `scripts/setup.sh` once ([setup.md](setup.md)), then come back here.

## Connect once

Do this only when `package.json` on `main` has the `deploy:live` script.

1. Open the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages), go to **Workers & Pages** and select the Worker `mcp-commonplace`.
2. Select **Settings**, then **Builds**, then **Connect**.
3. Choose **GitHub**, approve Cloudflare's GitHub app for this repository only, and pick the repository.
4. Fill in the build settings:

   | Setting | Value |
   |---|---|
   | Git branch | `main` |
   | Build command | `npm run typecheck` |
   | Deploy command | `npm run deploy:live` |
   | Root directory | leave empty |
   | API token | **Create new token** (Cloudflare makes and keeps it) |
   | Preview builds (builds for other branches) | off |

5. Save. The next merge to `main` deploys. To deploy without a merge, push any commit to `main`.

The deploy command matters most. The default, `npx wrangler deploy`, would send this repo's placeholder settings to your live Worker. A guard in `wrangler.toml` is there to stop that command, but it has been seen to work only with Wrangler on a developer machine, never in a real Cloudflare build. Do not rely on it: check the deploy command before you save.

Workers Builds does not wait for GitHub Actions. If you want the tests to pass first, protect `main` on GitHub so that a pull request needs the CI checks before it can merge.

## What a deploy does

1. Refuses to run on any branch but `main`.
2. Reads the live Worker's vars, bindings and settings from Cloudflare, and the code settings (entry file, compatibility date and flags, observability, cron triggers, the memory object and its migration) from `wrangler.toml`.
3. Writes a temporary config that keeps every live var and binding. Secrets stay where they are; the script checks they exist but cannot read them.
4. Stops before touching anything if a placeholder, a missing secret, a lost binding or a setting it does not know would result.
5. Notes the active version, deploys, and checks that the new version still has everything.
6. Creates the cron triggers in `wrangler.toml` (the nightly tidy) if Wrangler has not already done so. They replace triggers set in the dashboard. The tidy itself runs only with the memory object switched on.
7. Checks the public address in `MCP_RESOURCE`: `/mcp` asks for sign-in (401), both OAuth documents answer, and `/` answers. It needs three clean rounds in a row and gives up after 24 rounds or four minutes, well inside Cloudflare's 20-minute build limit.
8. If anything after the deploy is wrong, puts the noted version and its cron triggers back, checks again, and fails the build. If somebody else's deployment went live during the checks, it leaves that one alone and says so. The deploy that creates the memory object cannot be rolled back: if its version answers correctly and only the cron trigger could not be created, the build fails with exactly that and nothing is put back.

The build log shows setting names and version ids only, never values, addresses, resource ids, tokens or account ids.

To change a var or secret, use **Settings > Variables and Secrets** in the dashboard. The next deploy keeps your change.

## The deploy that creates the memory object

The memory object is a Durable Object that does the heavy work ([architecture.md](architecture.md#where-the-work-runs)). The class is part of the code, so nothing needs creating first: the first deploy with it in `wrangler.toml` creates it. The script adds the binding, keeps it from then on, and fails if a deploy loses it.

**That one deploy cannot be undone with a rollback.** Cloudflare: "Once a lifecycle change is deployed, rollbacks cannot take place to any version prior to the one that included the change" ([gradual deployments with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/)). The script says so before it deploys. It still tries its automatic rollback if the checks fail, and expects a refusal. That is why this deploy sends the object nothing: the script sets the variable `USE_MEMORY_ENGINE` to `off`, unless you set that variable yourself, and the build log says so. You switch the object on afterwards ([below](#switch-to-the-memory-object)), and that step can be undone.

If this deploy is bad, go forward to the old code:

1. Make a branch from the commit that worked.
2. In its `src/worker/index.ts` add `import { DurableObject } from "cloudflare:workers";` and `export class MemoryEngine extends DurableObject {}`.
3. Take `wrangler.toml`, `scripts/deploy-live.ts`, `scripts/guard-deploy.ts` and `tests/deploy-live.test.ts` from the bad commit.
4. Merge it. The class stays, empty and unused.

You can also do these four steps first, before the new code. Then even the new code can be rolled back to the old.

Keep the binding and the migration in `wrangler.toml` for good. To stop using the object, use the switch below.

## Switch to the memory object

The object does the work when it is bound and `USE_MEMORY_ENGINE` is not `off`. After the deploy that created it, switch it on by hand: open the Worker, then **Settings > Variables and Secrets**, and set `USE_MEMORY_ENGINE` to `on` (deleting it does the same). It takes effect at once, without a merge, and later deploys keep it. Setting it back to `off` undoes it the same way. While it is off, agents do not get `memory_brief` and the nightly tidy is skipped.

A Worker whose object exists but that has no `USE_MEMORY_ENGINE` variable uses the object. An instance made by `scripts/setup.sh` or `scripts/new-instance.ts` starts that way: it is new, so there is nothing to protect.

The deploy's own checks cannot see the object, because nothing reaches it without signing in. So after switching on, check by hand:

1. In a connected app, call `memory_brief` for a real task, then `memory_search`. Apps that were connected before may need to reconnect to see the new tool.
2. In the dashboard open the Worker, then **Observability**, and look at the CPU time of the `MemoryEngine` entries. Up to about 5 seconds is known to work on the Free plan ([measured](architecture.md#where-the-work-runs)). If `memory_brief` ends with `exceededCpu` or `exceededResources`, set `USE_MEMORY_ENGINE` to `off`.

## Add an optional feature

Create the resource first, then add a build variable under **Settings > Builds > Build variables and secrets**. The next deploy adds the binding. From then on it is a live binding like any other, so the build variable can go.

| Build variable | Value | Binding it adds |
|---|---|---|
| `RUNS_DB_ID` | D1 database id | `RUNS_DB` |
| `INDEX_KV_ID` | KV namespace id | `INDEX_KV` |
| `VECTORIZE_INDEX` | Vectorize index name | `VECTORIZE` |
| `ENABLE_AI` | `true` | `AI` |
| `FILES_BUCKET` | R2 bucket name | `FILES` |

If a variable names a different resource from the live binding, the deploy stops.

The token Cloudflare creates has no D1, Vectorize or Workers AI permission. If Cloudflare refuses the deploy for that reason, nothing changes on the live Worker. Add the missing permission to the build token under **My Profile > API Tokens** and retry the build.

## Go back to an earlier version

A failed check rolls back by itself. If a deploy passes its checks but you do not like the result:

- **In the dashboard:** open the Worker, then **Deployments**, find the version, open its three-dot menu and select **Rollback**. The build log prints the id of the version that was active before.
- **With the script:** `npm run deploy:live -- --rollback <version id>`. This needs Cloudflare credentials in the environment, so it suits a build (set it as the deploy command, retry the build, then set the command back).

The next merge deploys `main` again, so revert the change there too, and remove the build variable if you were adding an optional feature. That deploy starts from the vars and bindings of the version that is live, not from the one you rolled back.

Secrets are the exception. Wrangler copies them from the newest upload, even if that version was rolled back:

- If you rolled back because a secret had a wrong value, set the right value before the next merge.
- If the newest upload lacks a secret the live version has, or has a secret with the name of a live var, the deploy stops before touching anything and names the command that fixes it.

Cloudflare refuses a rollback past the deploy that created the memory object (above); `--rollback` then says so and points there. A rollback restores code, vars and bindings. It does not undo changes to stored data (KV, D1, R2, Vectorize) or cron triggers; the automatic rollback restores the cron triggers separately, the other two do not. Cloudflare refuses a rollback to a version whose KV namespace or R2 bucket has been deleted.

If the log says `ROLLBACK FAILED`, the Worker may be broken: use the dashboard steps with the version id printed there.

## Undo the connection

**Settings > Builds > Disconnect**. The live Worker keeps running as it is and merges stop deploying. To remove access fully, also delete the build token under **My Profile > API Tokens** and uninstall Cloudflare's app under your GitHub settings, **Applications**. You can still deploy by hand with your own `wrangler.local.toml` ([setup.md](setup.md)).

## Try it without deploying

`npm run deploy:live -- --dry-run` reads the live settings, builds the config and bundles the code, and changes nothing. It also needs credentials, so set it as the deploy command for one build if you want to see it work first.

`npx wrangler dev`, `npx wrangler deploy --dry-run` and `npx wrangler deploy -c wrangler.local.toml` work as before on Linux and macOS. Run them from the top folder of the repo. On Windows the guard cannot see which flags you used, so it refuses the last two: delete the `[build]` block from your `wrangler.local.toml` and use `-c wrangler.local.toml` for both. (Windows behaviour is from reading the code; it has not been run there.)

## What Cloudflare's docs do not say

Checked on 26 December 2026 against the Workers Builds [configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/) and [troubleshooting](https://developers.cloudflare.com/workers/ci-cd/builds/troubleshoot/) pages. None of these has been tried on a real build yet.

- **How the token reaches the command.** The docs say a token is created and used, but not under which name. Wrangler reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, so the script does too. With no token it stops. With no account id it looks through the accounts the token can see.
- **Whether a token without D1, Vectorize or AI permission may keep or add such a binding.** If not, the upload is refused and the live version stays.
- **Whether the guard on `npx wrangler deploy` runs in a build.** The configuration page says two things. One paragraph: "The deploy command can still trigger a build: `wrangler deploy` runs `build.command` if configured." A note further down: "Currently, Workers Builds does not honor the configurations set in Custom Builds within your Wrangler configuration file." The first describes exactly what the guard needs, and the second may mean only Cloudflare's own build step, but no real build has settled it.
- **What the settings call returns after a rollback.** The script takes it to be the newest upload, and uses it only to check secret names and for script-level settings such as limits and placement.
- **Whether the build token may create a Durable Object class.** The docs name no permission beyond editing Workers scripts.
- **How long a new version takes to reach every location.** That is why the check wants three clean rounds. A location that still serves the old version could, in theory, hide a fault in the new one.
- Two of the API calls used (Worker settings and the workers.dev setting) are marked deprecated. If Cloudflare removes them, the script stops before deploying.
