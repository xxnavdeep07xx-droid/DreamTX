# DreamTX Worker deployment

This deploys the existing Cloudflare Worker and its Durable Objects. The repository intentionally contains no Cloudflare API token or account-specific credential. Keep credentials in Wrangler's local login session or a secret manager; never commit them to `wrangler.toml`, `.dev.vars`, scripts, or documentation.

## Prerequisites

- Node.js and npm (use the version pinned by the repository CI where practical).
- Rust stable with the `wasm32-unknown-unknown` target.
- `wasm-pack` (`cargo install wasm-pack --locked`).
- Cloudflare account access authorized for the Worker and Durable Object bindings/migrations declared in `wrangler.toml`.
- `curl` for the post-deploy health smoke.

## Authenticate safely

For an interactive local deploy, from the repository root run:

```sh
cd worker
npx wrangler login
npx wrangler whoami
```

For an automated deploy, expose a narrowly scoped `CLOUDFLARE_API_TOKEN` through the CI or machine secret manager. Set `CLOUDFLARE_ACCOUNT_ID` there too when Wrangler cannot infer the intended account. Do not pass the token as a command-line argument, paste it into a file, or print it in logs. Revoke leaked or retired tokens immediately; do not rely on rotation schedules as the only protection.

## One-command deploy

From the repository root:

```sh
scripts/deploy-worker.sh
```

The script installs exactly the locked npm dependencies, builds the Rust engine to wasm, runs the Worker typecheck and local MCP end-to-end test, verifies Wrangler authentication, deploys, then retries `/health` until the deployed Rust wasm engine reports ready. It exits non-zero on any failed step. If Wrangler cannot infer the deployed workers.dev origin, supply it explicitly:

```sh
WORKER_URL="https://<worker>.<account-subdomain>.workers.dev" scripts/deploy-worker.sh
```

The script never reads or embeds a token from the repository. Wrangler obtains authentication from its login session or environment.

For a manual deploy/debug cycle instead:

```sh
cd worker
npm ci
npm run build:wasm
npm run typecheck
npm test
npx wrangler deploy
```

## Post-deploy smoke checklist

1. Confirm `GET https://<worker-origin>/health` returns HTTP 200 with `ok: true`, `engineReady: true`, and `engine: "wasm"`.
2. In DreamTX, open the AI pairing sheet for a deck and create a pairing.
3. Configure an MCP client with the pairing URL shown by the app; treat that URL as a credential and do not paste it into logs or public issues.
4. Ask the client to list DreamTX tools, create a small deck, add a slide, and set a theme colour (set_theme_color); confirm the changed deck appears in the app.
5. Revoke the pairing from the app and verify that the old pairing URL no longer authorizes MCP calls.

## Rollback and Durable Object changes

Use the Cloudflare dashboard's Deployments view to roll back to the last known-good Worker deployment. A Worker rollback does not reverse Durable Object data or schema changes. Keep Durable Object migrations additive and review any migration separately before deploying; do not reuse or rewrite a migration tag that has already shipped.

The local CI test exercises the Worker and SQLite Durable Objects under Wrangler's local runtime. It does not prove production account permissions, global placement, or a real mobile-to-Cloudflare network path; run the smoke checklist after each production deploy.
