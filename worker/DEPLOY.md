# DreamTX Worker deployment

The backend is a Cloudflare Worker with two Durable Object classes
(`PairingRegistry`, `DeckDO`) and the Rust `deck-core` compiled to wasm.
This is the operator's runbook.

**Credential rule.** No Cloudflare API token belongs in this repository, in
`wrangler.toml`, in a `.dev.vars` file, in a shell script, or in chat. Tokens
live in (a) your machine's Wrangler login session or shell environment, or
(b) the GitHub Actions secret `CLOUDFLARE_API_TOKEN`. Anything that was ever
pasted into a chat window should be revoked and re-minted before use.

---

## 1. Deploy from GitHub Actions (recommended)

`.github/workflows/deploy-worker.yml` builds the wasm engine, typechecks,
runs the unit + both end-to-end suites against a local workerd, deploys, and
smoke-tests `/health`. It runs on pushes to `main` that touch `worker/**`
and on manual dispatch.

One-time setup in **Settings → Secrets and variables → Actions**:

| Secret | Required | What it is |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | yes | API token with **Workers Scripts: Edit** and **Account Settings: Read**. Durable Objects are covered by Workers Scripts. |
| `CLOUDFLARE_ACCOUNT_ID` | yes | Account id (`dash.cloudflare.com` → Workers). |
| `CLOUDFLARE_WORKER_URL` | no | The worker origin for the smoke check when it is not the plain `*.workers.dev` URL (custom domain, or a stable hostname). |
| `DREAMTX_ADMIN_TOKEN` | no | Enables `GET /admin/status`. Must be ≥16 characters. Absent → the route answers 404. |

### First run: reading the result

The workflow does everything that needs no Cloudflare account *first* — build
wasm, typecheck, unit tests, both end-to-end suites, and an offline bundle
validation (`wrangler deploy --dry-run`). If a run is red, the failing step
tells you which layer is broken:

| Failing step | Meaning |
|---|---|
| build wasm / typecheck / unit / e2e / bundle validation | A code problem — the deploy never started. Nothing was changed in your Cloudflare account. |
| **Check Cloudflare credentials** | The one blocker you fix: a missing or wrongly-named secret (see below), or a token Cloudflare rejected. |
| Deploy | Credentials are fine; read the Cloudflare error. |
| Post-deploy health smoke | The Worker deployed but `/health` does not report `engine: "wasm"` — usually the wasm build was skipped. |

A red run **before** the credential steps is not a failed deploy — nothing was
uploaded. Once both secrets exist, only `Deploy` and the smoke check remain.

The gate distinguishes the three common mistakes and never prints a value:

- **Missing** → names the exact missing secret(s).
- **Found under Variables instead of Secrets** → tells you to move it (a token
  in Variables is readable by anyone who can read the repo).
- **Present but rejected** → the token is expired/revoked, lacks
  `Workers Scripts: Edit`, or the account id belongs to a different account.

`scripts/deploy-worker.sh` runs the same pipeline locally and ends with the
same `wrangler deploy --dry-run` check, so a bundle that cannot upload is
caught before it reaches CI.

Creating the token: Cloudflare dashboard → **My Profile → API Tokens →
Create Token → Custom token** → permission `Account → Workers Scripts →
Edit`, `Account → Account Settings → Read` → scope to the one account →
Create. Copy the value **once**, straight into the GitHub secret field.
Rotate freely: nothing in the repo depends on the value.

Manual deploy: **Actions → deploy-worker → Run workflow**. Tick `dry_run` to
build and test without deploying.

### This deployment (live)

```
https://dreamtx-worker.xx-navdeep07-xx.workers.dev
```

Verified: `GET /health` returns `ok: true`, `engine: "wasm"`,
`engineReal: true`, and both bindings present.

Paste that origin into the DreamTX pairing sheet's **server URL** field
(it is also the field's hint), tap **Generate pairing code**, then add the
MCP URL it produces (`<origin>/p/<code>-<secret>/mcp`) as a **custom
connector** in the AI client's settings (Claude: Settings > Connectors —
not pasted into the chat). Section 4 below is the full smoke checklist.

## 2. Deploy from your own machine (alternative)

```sh
cd worker
npx wrangler login          # or: export CLOUDFLARE_API_TOKEN=... (never a file)
npm ci
npm run build:wasm
npm run typecheck
npm test                    # unit + MCP e2e + hardening e2e (local workerd)
npx wrangler deploy
curl -fsS https://<worker>.<subdomain>.workers.dev/health
```

`scripts/deploy-worker.sh` wraps the same sequence plus a `/health` retry
loop. It reads the token only from Wrangler's session or the environment.

Set the optional admin secret once:

```sh
printf '%s' "$DREAMTX_ADMIN_TOKEN" | npx wrangler secret put DREAMTX_ADMIN_TOKEN
```

**Never** put a token in `.dev.vars` and commit it. `.dev.vars` is
git-ignored, but the safest habit is to keep the token in the shell for one
command at a time.

---

## 3. Routes and trust model

| Route | Auth | Purpose |
|---|---|---|
| `GET /` | none | Short service blurb. |
| `GET /health` | none | Liveness, engine identity (`wasm` / `wasm-stub` / `ts-fallback`), binding presence. Never initializes the engine before answering. |
| `GET /admin/status` | `X-Admin-Token` | Pairing/deck counts. Only exists when `DREAMTX_ADMIN_TOKEN` is set. |
| `POST /pair` | none (app call) | Returns the MCP pairing token **and** a per-deck access key. |
| `POST /pair/revoke` | none (app call) | Kills a pairing: the MCP URL stops working immediately. |
| `POST /p/<code>-<secret>/mcp` | pairing token | MCP over Streamable HTTP (JSON-RPC POST). |
| `POST /decks/<id>/init` | deck key | The app pushes its baseline deck. |
| `POST /decks/<id>/op` | deck key | The app applies one engine command. |
| `GET /decks/<id>/state` | none | The app's catch-up read (and what the MCP live reads use). |
| `GET /decks/<id>/ws` | deck key (header or `?key=`) | Live deck socket; `subscribe` answers with a versioned snapshot. |
| `POST /decks/<id>/event` | deck key | Pre-presenter broadcast passthrough. |

**Two credentials, on purpose.**

- The **pairing token** (`1234-ABCDEFGH`) is in the MCP URL itself, because
  chat connectors cannot always send headers. Treat the URL as a password.
- The **deck access key** (32-char base64url, minted per pairing) gates the
  app's own sync surface. Deck ids are short and are *not* secret, so without
  this key anyone who saw a deck id could rewrite or watch that deck.

Pairing is re-minting by design: pairing the same deck again issues a new key
and revokes the old pairing. "Revoke" in the app makes the MCP URL useless
immediately. Pairings expire after `PAIRING_TTL_MINUTES` (repo default 1440,
i.e. 24 h — the registry clamps at 24 h) whether or not they were used.

## 4. Post-deploy smoke checklist

1. `GET /health` → `ok: true`, `engine: "wasm"`, `engineReal: true`,
   `bindings.registry` and `bindings.decks` both `true`.
2. `GET /admin/status` → 404 if the admin secret is not set, otherwise a
   200 with `X-Admin-Token`.
3. In the DreamTX app: open the pairing sheet, enter the worker URL, tap
   **Generate pairing code**. Expect a code, an MCP URL, and status
   `paired — waiting for your AI`.
4. Add the MCP URL as a custom connector in ChatGPT / Claude / any MCP
   client's settings (Claude: Settings > Connectors). Ask it to list tools,
   then `create_deck`, then `add_slide`. The deck must appear in the app
   without a refresh (the socket pushes `update` frames).
5. Tap **Revoke** in the app. The old MCP URL must answer 401 on the next
   call.
6. Re-pair, update the connector URL, and confirm the new code works.

## 5. Rollback and Durable Object changes

Use the dashboard's **Deployments** view to roll the Worker code back to
the last known-good version. A code rollback does not reverse Durable Object
data. Keep migrations additive and never reuse or rewrite a shipped migration
tag (`v1` has shipped its class list).

Deck state is chunked (`deck:p:<n>` + `deck:chunks` + `meta`). An older
build that predates chunking cannot read a deck written by this build; roll
forward, or clear the deck by re-pairing and pushing a fresh baseline.

The local CI suites run the Worker and SQLite Durable Objects under
Wrangler's local runtime. They do not prove production account permissions,
global DO placement, or the mobile → Cloudflare network path — hence the
smoke checklist after every production deploy.
