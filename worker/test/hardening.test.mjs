/**
 * Backend hardening e2e — runs against a REAL local Worker (wrangler dev,
 * the same workerd runtime and bundling as production).
 *
 *   npm run test:e2e:hardening
 *
 * What this protects (each line was a real defect found while building the
 * production backend):
 *
 *  1. The live-update WebSocket completes its upgrade. The Worker used to
 *     rebuild the Durable Object's 101 response through `new Response(...)`,
 *     which throws for status 101 — so every upgrade was a 500 and the app's
 *     "watch the AI build live" leg could never have worked in production.
 *  2. Decks larger than a single Durable Object value (>128 KiB) persist
 *     and round-trip (chunked storage), stale chunks are dropped when a deck
 *     shrinks, and an over-cap push is refused with 413 without corrupting
 *     the stored deck.
 *  3. Writes are serialized: concurrent mutations get distinct, increasing
 *     versions and none is lost.
 *  4. The app's sync surface is gated by the pairing-minted deck access key
 *     (re-pairing rotates it; a keyless push onto a keyed deck is refused).
 *  5. /pair/revoke kills the MCP URL immediately.
 *  6. /admin/status is absent (404) unless DREAMTX_ADMIN_TOKEN is configured.
 *
 * Like the MCP flow test, this spawns `wrangler dev` itself. It does not
 * need the wasm engine: it exercises storage, auth, versioning and the
 * socket, all of which are engine-independent.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const WORKER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.HARDENING_BASE_URL ?? "http://127.0.0.1:8788";
// Per-process namespace: Durable Object state persists in .wrangler/state,
// so fixed deck ids made a second run inherit the first run's key and
// version (test 9 caught this). Every id in this file derives from RUN.
const RUN = `h${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
const DECK_ID = `${RUN}_deck`;
const AI_DECK_ID = `${RUN}_ai`;

/**
 * A deck that satisfies deck-core's model exactly (content is tagged by
 * `kind` with every non-Option field present; objects are Shapes). Every
 * /op round-trips the whole deck through the engine, so an invalid fixture
 * fails on an unrelated assertion — which is precisely what happened when
 * these fixtures invented fields. Keep this as the single source of truth.
 */
const validDeck = (id, { slides = 2 } = {}) => ({
  id,
  title: "Valid",
  version: 1,
  dna: { family: "swiss_editorial", seed: 42 },
  slides: Array.from({ length: slides }, (_, i) => ({
    id: `s${i}`,
    archetype: "statement",
    content: { kind: "statement", text: `Statement ${i}` },
  })),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
let child = null;
let pairing = null;

before(async () => {
  child = spawn("npx", ["wrangler", "dev", "--local", "--port", "8788", "--ip", "127.0.0.1"], {
    cwd: WORKER_ROOT,
    detached: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error(`wrangler dev did not answer within 120s:\n${logs.slice(-30).join("")}`);
});

after(() => {
  if (!child) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
});

const headers = (key) => ({
  "content-type": "application/json",
  ...(key ? { "x-dreamtx-deck-key": key } : {}),
});

async function post(pathname, body, key) {
  const r = await fetch(`${BASE}${pathname}`, {
    method: "POST",
    headers: headers(key),
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

/**
 * Durable Object storage is SQLite-backed; back-to-back tests that recreate
 * the same DO can race the previous instance's flush. A short settle avoids
 * that without hiding real failures (a persistent 500 still fails here).
 */
async function settle(ms = 400) {
  await sleep(ms);
}

async function state() {
  const r = await fetch(`${BASE}/decks/${DECK_ID}/state`);
  return (await r.json()) ?? {};
}

/** Rich diagnostic for CI annotations: what does the DO think right now? */
async function describe(deckId = DECK_ID) {
  const raw = await fetch(`${BASE}/decks/${deckId}/state`).then((r) => r.text()).catch((e) => String(e));
  return `state(${deckId})=${raw.slice(0, 600)}`;
}

/**
 * Print a diagnostic as its own console group. The workflow scans stdout for
 * "DREAMTX-DIAG" and turns each following line into an annotation, so a CI
 * failure explains itself even when the reporter's own framing is opaque.
 */
function diag(...lines) {
  console.log("DREAMTX-DIAG " + lines.join(" | ").replace(/\s+/g, " ").slice(0, 800));
}

/** Open the deck socket with ?key= (browsers cannot set WS headers). */
function socket(key) {
  return new Promise((resolve) => {
    const url = `ws://${BASE.replace(/^http:\/\//, "")}/decks/${DECK_ID}/ws${key ? `?key=${encodeURIComponent(key)}` : ""}`;
    const ws = new WebSocket(url);
    const messages = [];
    let settled = false;
    const finish = (opened) => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {}
      resolve({ opened, messages });
    };
    ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", since_version: 0 }));
    ws.onmessage = (e) => messages.push(JSON.parse(e.data));
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(messages.length > 0);
    setTimeout(() => finish(messages.length > 0), 3000);
  });
}

test("pairing mints a deck access key and revoke kills the MCP URL", async () => {
  const pair = await post("/pair", { deckId: DECK_ID });
  assert.equal(pair.status, 200, JSON.stringify(pair.body));
  assert.match(pair.body.code, /^\d{4}$/);
  assert.match(pair.body.token, /^\d{4}-[A-Z0-9]{8}$/);
  assert.match(pair.body.pairingKey, /^[A-Za-z0-9_-]{32}$/, "32-char base64url deck key");
  pairing = pair.body;

  const ping = await post(`/p/${pair.body.token}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(ping.status, 200, "pairing token authorizes MCP");

  const revoked = await post("/pair/revoke", { deckId: DECK_ID });
  assert.equal(revoked.body.ok, true);
  const after = await post(`/p/${pair.body.token}/mcp`, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.equal(after.status, 401, "a revoked pairing URL stops working immediately");
});

test("large decks persist in chunks, shrink cleanly, and refuse an over-cap push", async () => {
  const fresh = await post("/pair", { deckId: DECK_ID });
  pairing = fresh.body;
  const key = pairing.pairingKey;

  // Every slide must deserialize as deck-core's Slide: content is tagged by
  // `kind` and each archetype has REQUIRED fields (statement needs `text`),
  // and objects must be Shapes (preset/x/y/w/h) — a `{kind:"text"}` object is
  // rejected wholesale. The bulk comes from long text, not invented fields.
  const slides = Array.from({ length: 350 }, (_, i) => ({
    id: `s${i}`,
    archetype: "statement",
    content: { kind: "statement", text: `Slide ${i}. ${"Lorem ipsum dolor sit amet. ".repeat(40)}` },
    objects: [
      {
        id: `o${i}`,
        preset: "rect",
        x: 40, y: 40, w: 600, h: 120,
        fill: { type: "solid", color: "1A4FBF" },
      },
    ],
  }));
  const deck = { id: DECK_ID, title: "Big", version: 1, dna: { family: "swiss_editorial", seed: 42 }, slides };
  assert.ok(JSON.stringify(deck).length > 128 * 1024, "fixture must exceed the single-value ceiling");

  await settle();
  const init = await post(`/decks/${DECK_ID}/init`, { deck }, key);
  assert.equal(init.status, 200, `init must accept a ${(JSON.stringify(deck).length / 1024) | 0} KiB deck: ${JSON.stringify(init.body)}`);

  const s1 = await state();
  assert.equal(s1.slides, 350, "all 350 slides stored");
  assert.equal(s1.deck.slides[349].objects[0].preset, "rect", "object content intact after chunking");
  assert.ok(s1.deck.slides[349].content.text.includes("Slide 349"), "slide text intact after chunking");

  const small = { ...deck, slides: deck.slides.slice(0, 3) };
  const shrink = await post(`/decks/${DECK_ID}/init`, { deck: small }, key);
  assert.equal(shrink.status, 200, JSON.stringify(shrink.body));
  const s2 = await state();
  assert.equal(s2.slides, 3, "stale chunks are dropped when the deck shrinks");
  assert.equal(s2.deck.slides.length, 3);

  const huge = { id: DECK_ID, slides: [{ id: "s0", blob: "y".repeat(4 * 1024 * 1024) }] };
  const over = await post(`/decks/${DECK_ID}/init`, { deck: huge }, key);
  assert.equal(over.status, 413, "over-cap decks are refused, not truncated");
  const s3 = await state();
  assert.equal(s3.slides, 3, "the stored deck survives a rejected oversized push");
});

test("the app sync surface is gated by the deck key", async () => {
  const key = pairing.pairingKey;
  diag("t3 start", `key=${key.slice(0, 4)}…`, await describe());
  const noKey = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "statement", content: { kind: "statement", text: "A guarded write." } } });
  assert.equal(noKey.status, 401, `keyless write: ${JSON.stringify(noKey.body)} | ${await describe()}`);
  const wrongKey = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "statement", content: { kind: "statement", text: "A guarded write." } } }, "A".repeat(32));
  assert.equal(wrongKey.status, 401, "a wrong key is refused");
  const badShape = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide" } }, "short");
  assert.equal(badShape.status, 401, "a malformed key is refused");
  assert.match(JSON.stringify(badShape.body), /key/, "the refusal names the credential");
  const ok = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "statement", content: { kind: "statement", text: "A guarded write." } } }, key);
  diag("t3 keyed op", `status=${ok.status}`, JSON.stringify(ok.body), await describe());
  assert.equal(ok.status, 200, `keyed write: ${JSON.stringify(ok.body)} | ${await describe()}`);
  assert.equal(ok.body.keyed, true, `keyed flag: ${JSON.stringify(ok.body)}`);

  // Only deck mutations are accepted here; exports are not an app route.
  const notMutation = await post(`/decks/${DECK_ID}/op`, { command: { op: "export_pptx" } }, key);
  assert.equal(notMutation.status, 400);
  assert.match(notMutation.body.error, /not a deck mutation/);

  // A keyless push onto a keyed deck cannot overwrite it.
  const keylessInit = await post(`/decks/${DECK_ID}/init`, { deck: { id: DECK_ID, slides: [] } });
  assert.equal(keylessInit.status, 401, "keyless re-init is refused once a key is bound");
});

test("re-pairing rotates the deck key", async () => {
  // Same deck; test 3 left a key bound via /init on the app side.
  const before = pairing.pairingKey;
  const fresh = await post("/pair", { deckId: DECK_ID });
  assert.match(fresh.body.pairingKey, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(fresh.body.pairingKey, before, "each pairing mints a new key");

  await settle();
  // A valid deck (deck-core rejects a slide with no `content` on the next op).
  const baseline = {
    id: DECK_ID,
    title: "Rotated",
    version: 1,
    dna: { family: "swiss_editorial", seed: 42 },
    slides: [{ id: "s1", archetype: "statement", content: { kind: "statement", text: "Rebound." } }],
  };
  const reinit = await post(`/decks/${DECK_ID}/init`, { deck: baseline }, fresh.body.pairingKey);
  diag("t4 reinit", `status=${reinit.status}`, JSON.stringify(reinit.body), await describe());
  assert.equal(reinit.status, 200, `re-init after rotation: ${JSON.stringify(reinit.body)}`);

  const withNew = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "split", content: { kind: "split", title: "Split", bullets: ["One", "Two"] } } }, fresh.body.pairingKey);
  assert.equal(withNew.status, 200, `new key write: ${JSON.stringify(withNew.body)} | ${await describe()}`);
  const withOld = await post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "split", content: { kind: "split", title: "Split", bullets: ["One", "Two"] } } }, before);
  assert.equal(withOld.status, 401, "the old key stops working");
  pairing = fresh.body;
});

test("live socket: key-gated upgrade, then hello + snapshot", async () => {
  const closed = await socket(null);
  assert.equal(closed.opened, false, "an unkeyed upgrade is refused");

  const open = await socket(pairing.pairingKey);
  assert.equal(open.opened, true, `upgrade must complete (got ${JSON.stringify(open.messages)})`);
  assert.ok(open.messages.some((m) => m.type === "hello"), "hello frame");
  const snap = open.messages.find((m) => m.type === "snapshot");
  assert.ok(snap, "snapshot frame");
  assert.ok(snap.deck && Array.isArray(snap.deck.slides), "snapshot carries the real deck");
});

test("writes are serialized: concurrent mutations get distinct, increasing versions", async () => {
  const key = pairing.pairingKey;
  const s0 = await state();
  const before = s0.version;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      post(`/decks/${DECK_ID}/op`, { command: { op: "add_slide", archetype: "split", content: { kind: "split", title: "Split", bullets: ["One", "Two"] } } }, key).then((r) => r.body),
    ),
  );
  const versions = results.map((r) => r.version).sort((a, b) => a - b);
  assert.equal(new Set(versions).size, 8, `versions must not collide: ${JSON.stringify(versions)}`);
  assert.deepEqual(versions, Array.from({ length: 8 }, (_, i) => before + 1 + i), "strictly monotonic");
  const after = await state();
  const beforeSlides = s0.slides;
  assert.equal(after.slides, beforeSlides + 8, "every concurrent write landed exactly once");
  assert.equal(results.filter((r) => r.ok).length, 8, "every concurrent write reported success");
});

test("/admin/status is absent unless DREAMTX_ADMIN_TOKEN is configured", async () => {
  const r = await fetch(`${BASE}/admin/status`);
  assert.equal(r.status, 404, "no admin surface without the secret");
  const health = await (await fetch(`${BASE}/health`)).json();
  assert.equal(health.admin, false);
});

test("CORS preflight echoes the caller origin", async () => {
  const r = await fetch(`${BASE}/decks/${DECK_ID}/state`, {
    method: "OPTIONS",
    headers: { origin: "https://chat.example", "access-control-request-method": "POST" },
  });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://chat.example");
});

test("the paired AI keeps working after the app binds its deck key", async () => {
  // The exact production sequence: app pairs → app pushes baseline with the
  // key → the AI (holding only the MCP URL) edits. The Worker must forward
  // the paired deck key to the DO on the AI's behalf.
  const pair = await post("/pair", { deckId: AI_DECK_ID });
  const key = pair.body.pairingKey;
  const mcpUrl = `/p/${pair.body.token}/mcp`;

  const rpc = async (id, method, params) => {
    const r = await post(mcpUrl, { jsonrpc: "2.0", id, method, params });
    return { status: r.status, body: r.body };
  };

  const created = await rpc(1, "tools/call", { name: "create_deck", arguments: { title: "AI after bind" } });
  assert.equal(created.body.result?.isError, undefined, JSON.stringify(created.body).slice(0, 300));
  const deck = JSON.parse(created.body.result.content[0].text).deck;

  await settle();
  const init = await post(`/decks/${AI_DECK_ID}/init`, { deck }, key);
  assert.equal(init.status, 200, `app baseline push: ${JSON.stringify(init.body)}`);

  // Now the app has bound its key. The AI cannot present it — but the
  // pairing token is still valid, so its write must land.
  const v0 = (await (await fetch(`${BASE}/decks/${AI_DECK_ID}/state`)).json()).version;
  const add = await rpc(2, "tools/call", { name: "add_slide", arguments: { archetype: "statement", content: { kind: "statement", text: "The AI writes." } } });
  assert.equal(add.body.result?.isError, undefined, `AI write refused: ${JSON.stringify(add.body).slice(0, 300)}`);

  const st = await (await fetch(`${BASE}/decks/${AI_DECK_ID}/state`)).json();
  // The app's /init bumps once, the AI's add_slide bumps once.
  assert.equal(st.version, v0 + 1, `one bump for the AI write: ${v0} → ${st.version}`);
  assert.equal(st.slides, deck.slides.length + 1, "the AI's slide is in the app-visible deck");

  // The app's key flows the other way too: the AI's tool result carries the
  // updated deck so the model can keep building from authoritative state.
  const text = JSON.parse(add.body.result.content[0].text);
  assert.ok(text.deck && text.deck.slides.length >= 2, "tool result returns the deck");

  // And a revoked pairing locks the AI out on its very next call.
  await post("/pair/revoke", { deckId: AI_DECK_ID });
  const afterRevoke = await rpc(3, "tools/call", { name: "add_slide", arguments: { archetype: "split", content: { kind: "split", title: "Next", bullets: ["a", "b"] } } });
  assert.equal(afterRevoke.status, 401, "revoked pairing stops the AI immediately");
});
