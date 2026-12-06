#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKER_DIR="$ROOT/worker"
cd "$WORKER_DIR"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js and npm are required to build and deploy DreamTX Worker." >&2
  exit 1
fi
# Node >= 22: the worker unit suite loads TypeScript sources through
# `node --experimental-strip-types`, which older majors reject outright.
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node 22 or newer is required (found $(node --version)); the worker's" >&2
  echo "unit suite uses --experimental-strip-types." >&2
  exit 1
fi
if ! command -v cargo >/dev/null 2>&1 || ! command -v wasm-pack >/dev/null 2>&1; then
  echo "Rust stable, the wasm32-unknown-unknown target, and wasm-pack are required." >&2
  echo "Install wasm-pack with: cargo install wasm-pack --locked" >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required for the post-deploy health smoke." >&2
  exit 1
fi

# Start from the committed dependency lock for a repeatable deploy.
npm ci

# Wrangler reads credentials from its login session or environment. Never
# place API tokens in this script, wrangler.toml, or a checked-in env file.
if ! npx wrangler whoami >/dev/null 2>&1; then
  echo "Cloudflare authentication is required. Run 'npx wrangler login' locally or provide a scoped CLOUDFLARE_API_TOKEN through your secret manager." >&2
  exit 1
fi

npm run build:wasm
npm run typecheck
npm test

# Does the exact bundle that will be uploaded build? This catches binding,
# migration and import errors with no credentials and no side effects —
# before CI spends two minutes discovering the same thing.
npm run deploy:check

# Capture the deploy output so the URL can be smoke-tested. Preserve the
# original diagnostics on failure; Wrangler does not print the API token.
if ! DEPLOY_OUTPUT="$(npx wrangler deploy 2>&1)"; then
  printf '%s\n' "$DEPLOY_OUTPUT" >&2
  exit 1
fi
printf '%s\n' "$DEPLOY_OUTPUT"

WORKER_URL="${WORKER_URL:-$(printf '%s\n' "$DEPLOY_OUTPUT" | grep -Eo 'https://[^[:space:]]+\.workers\.dev' | tail -n 1 || true)}"
if [[ -z "$WORKER_URL" ]]; then
  echo "Deploy completed, but Wrangler did not report a workers.dev URL." >&2
  echo "Set WORKER_URL to the deployed origin and rerun the health smoke check." >&2
  exit 1
fi
WORKER_URL="${WORKER_URL%/}"

HEALTH_BODY=""
for attempt in {1..15}; do
  if HEALTH_BODY="$(curl --fail --silent --show-error --max-time 10 "$WORKER_URL/health" 2>/dev/null)"; then
    break
  fi
  HEALTH_BODY=""
  sleep 2
done
if [[ -z "$HEALTH_BODY" ]]; then
  echo "Worker deployed, but $WORKER_URL/health did not answer successfully." >&2
  exit 1
fi

if ! printf '%s' "$HEALTH_BODY" | node --input-type=module -e '
  let body = "";
  for await (const chunk of process.stdin) body += chunk;
  let health;
  try { health = JSON.parse(body); } catch { console.error("Health endpoint returned invalid JSON"); process.exit(1); }
  if (health.ok !== true || health.engineReady !== true || health.engine !== "wasm") {
    console.error(`Health smoke failed: ${JSON.stringify(health)}`);
    process.exit(1);
  }
'; then
  exit 1
fi

echo "Deploy and health smoke passed: $WORKER_URL/health (Rust wasm engine ready)."
