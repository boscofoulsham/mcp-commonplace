#!/usr/bin/env bash
# One-command setup for mcp-commonplace on Cloudflare Workers.
#
#   scripts/setup.sh --github-id <numeric id> --memory-repo <owner/name> \
#     [--client-id <GitHub OAuth app client id>] [--kv-id <KV namespace id>] [--url https://<worker>.workers.dev]
#
# It writes wrangler.local.toml (gitignored), creates the KV namespace if --kv-id is not given,
# deploys, then asks for the two secret values with hidden input. Values never touch shell history.
set -euo pipefail

GH_IDS=""; REPO=""; CLIENT_ID=""; KV_ID=""; URL=""
WRANGLER="${WRANGLER:-npx --yes wrangler}"
CFG="wrangler.local.toml"

usage() {
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --github-id) GH_IDS="${2:-}"; shift 2 ;;
    --memory-repo) REPO="${2:-}"; shift 2 ;;
    --client-id) CLIENT_ID="${2:-}"; shift 2 ;;
    --kv-id) KV_ID="${2:-}"; shift 2 ;;
    --url) URL="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

fail() { echo "setup: $*" >&2; exit 1; }
[[ "$GH_IDS" =~ ^[0-9]+(,[0-9]+)*$ ]] || fail "--github-id must be your numeric GitHub id (see https://api.github.com/users/<login>)"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "--memory-repo must look like owner/name"
[ -z "$KV_ID" ] || [[ "$KV_ID" =~ ^[0-9a-f]{32}$ ]] || fail "--kv-id must be a 32-character hex id"
[ -z "$URL" ] || [[ "$URL" =~ ^https://[a-z0-9.-]+$ ]] || fail "--url must be https://<host> with no path"

cd "$(dirname "$0")/.."
command -v node >/dev/null || fail "Node 22.18 or later is required"
[ -d node_modules ] || npm ci --no-audit --no-fund

echo "== Cloudflare sign-in"
if ! $WRANGLER whoami >/dev/null 2>&1; then $WRANGLER login; fi

if [ -z "$KV_ID" ]; then
  echo "== Creating the OAUTH_KV namespace"
  out="$($WRANGLER kv namespace create OAUTH_KV --no-update-config 2>&1)" || { echo "$out" >&2; fail "could not create the KV namespace"; }
  KV_ID="$(printf '%s' "$out" | grep -oE '[0-9a-f]{32}' | head -1)"
  [ -n "$KV_ID" ] || { echo "$out" >&2; fail "could not read the KV namespace id"; }
fi

write_config() {
  node - "$1" "$GH_IDS" "$REPO" "$KV_ID" "${2:-}" <<'EOF'
const fs = require("node:fs");
const [cfg, ids, repo, kv, url] = process.argv.slice(2);
let s = fs.readFileSync("wrangler.toml", "utf8");
s = s.replace("<kv-namespace-id>", kv)
  .replace("<your-numeric-github-id>", ids)
  .replace("<owner>/<private-memory-repo>", repo);
if (url) s = s.replace(/^MCP_RESOURCE = ".*"$/m, `MCP_RESOURCE = "${url}/mcp"`);
fs.writeFileSync(cfg, s);
EOF
}

write_config "$CFG" "$URL"

if [ -z "$URL" ]; then
  echo "== First deploy (to learn the URL)"
  out="$($WRANGLER deploy -c "$CFG" 2>&1)" || { echo "$out" >&2; fail "deploy failed"; }
  URL="$(printf '%s' "$out" | grep -oE 'https://[a-z0-9.-]+\.workers\.dev' | head -1)"
  [ -n "$URL" ] || { echo "$out" >&2; fail "could not read the workers.dev URL from the deploy output"; }
  write_config "$CFG" "$URL"
fi
echo "Worker URL: $URL"

echo "== Deploying"
$WRANGLER deploy -c "$CFG" >/dev/null

put_secret() { printf '%s' "$2" | $WRANGLER secret put "$1" -c "$CFG" >/dev/null; echo "   $1 set"; }
ask_secret() {
  local v=""
  while [ -z "$v" ]; do read -r -s -p "   Paste $1 (hidden), then press Enter: " v; echo; done
  put_secret "$1" "$v"
}

echo "== Secrets"
if [ -n "$CLIENT_ID" ]; then put_secret GITHUB_CLIENT_ID "$CLIENT_ID"; else ask_secret GITHUB_CLIENT_ID; fi
echo "   GitHub OAuth app callback must be: $URL/callback"
ask_secret GITHUB_CLIENT_SECRET
ask_secret MEMORY_GITHUB_TOKEN

echo "== Checking the live server"
code="$(curl -s -o /dev/null -w '%{http_code}' "$URL/mcp" || true)"
if [ "$code" = "401" ]; then
  echo "OK: $URL/mcp answers 401 and asks for sign-in, as it should."
  echo "Connector URL for every client: $URL/mcp"
else
  echo "Unexpected HTTP $code from $URL/mcp. Run: $WRANGLER tail -c $CFG   (it lists missing settings by name)"
  exit 1
fi
