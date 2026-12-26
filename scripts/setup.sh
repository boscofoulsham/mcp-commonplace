#!/usr/bin/env bash
# One-command setup for mcp-commonplace on Cloudflare Workers. Safe to run again.
#
#   scripts/setup.sh --github-id <numeric id> --memory-repo <owner/name> \
#     [--client-id <GitHub OAuth app client id>] [--kv-id <KV namespace id>] [--url https://<worker>.workers.dev] \
#     [--allow-app chatgpt] [--allow-host <host>] [--remove-host <host>] [--hybrid] [--no-runs] [--reset-secrets]
#
# It writes wrangler.local.toml (gitignored), creates the KV namespace and the D1 database for live run state if
# they are missing (--hybrid adds Workers AI, Vectorize and a second KV namespace), deploys, then has Wrangler ask
# for the secret values with hidden input. Sign-in to Cloudflare is in the browser: no API token.
set -euo pipefail

case " $* " in
  *" -h "* | *" --help "*) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

cd "$(dirname "$0")/.."
command -v node >/dev/null || { echo "setup: Node 22.18 or later is required" >&2; exit 1; }
[ -d node_modules ] || npm ci --no-audit --no-fund
exec node scripts/setup.ts "$@"
