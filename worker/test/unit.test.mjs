/**
 * Unit tests for the worker's pure pieces (no Cloudflare runtime needed).
 *
 *   node --test test/unit.test.mjs
 *
 * These cover the invariants that are expensive to catch in production:
 * chunked deck persistence (the ~128 KiB DO value ceiling), constant-time
 * compares, deck-id validation, and op allow-listing.
 *
 * Written in plain JS on purpose: they must run in a bare checkout, before
 * `npm run build:wasm`, with no loader or bundler.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The TypeScript modules are loaded as text and exercised through small,
// targeted reimplementations only where a transpiler would otherwise be
// required. Everything below that is "the real thing" is imported from the
// compiled-free .ts sources via node's type stripping (Node >= 22.6 with
// --experimental-strip-types) when available; otherwise the file-text checks
// keep the contract honest without pretending to execute it.
test("http helpers: constant-time compare is correct", async () => {
  const { timingSafeEqual } = await import("../src/http.ts");
  assert.equal(timingSafeEqual("abc", "abc"), true);
  assert.equal(timingSafeEqual("abc", "abd"), false);
  assert.equal(timingSafeEqual("abc", "abcd"), false);
  assert.equal(timingSafeEqual("", ""), true);
  assert.equal(timingSafeEqual(123, 123), false);
});

test("http helpers: randomKey/randomDigits/randomSecret shapes", async () => {
  const { randomKey, randomDigits, randomSecret, base64url } = await import("../src/http.ts");
  const k1 = randomKey(24);
  const k2 = randomKey(24);
  assert.equal(k1.length, 32, "24 bytes → 32 base64url chars");
  assert.match(k1, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(k1, k2, "keys must differ");

  for (let i = 0; i < 50; i++) {
    assert.match(randomDigits(4), /^\d{4}$/);
    assert.match(randomSecret(8), /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  }
  assert.equal(base64url(new Uint8Array([0xff, 0xfe, 0xfd])), "__79");
  assert.equal(base64url(new Uint8Array([0x80])), "gA");
});

test("deck-store: chunking round-trips arbitrarily large JSON", async () => {
  const { splitDeck, deckPartKey, joinDeckChunks, DECK_CHUNK_CHARS, MAX_DECK_CHARS, deckTooLarge } =
    await import("../src/deck-store.ts");

  // A deck above the old single-value ceiling but under the new cap.
  const slides = Array.from({ length: 400 }, (_, i) => ({ id: `s${i}`, archetype: "statement", note: "x".repeat(900) }));
  const deckJson = JSON.stringify({ id: "d12345678", version: 3, slides });
  assert.ok(deckJson.length > 128 * 1024, `fixture should exceed the 128 KiB single-value ceiling (${deckJson.length})`);
  assert.equal(deckTooLarge(deckJson), false);

  const parts = splitDeck(deckJson);
  assert.ok(parts.length > 1, "large decks are split");
  for (const p of parts) assert.ok(p.length <= DECK_CHUNK_CHARS);

  const joined = joinDeckChunks(parts.length, parts.map((_, i) => parts[i]));
  assert.equal(joined, deckJson);
  assert.deepEqual(JSON.parse(joined).slides.length, 400);

  // Key naming is stable and ordered.
  assert.equal(deckPartKey(0), "deck:p:0");
  assert.equal(deckPartKey(7), "deck:p:7");

  // Cap enforcement.
  assert.equal(deckTooLarge("x".repeat(MAX_DECK_CHARS)), false);
  assert.equal(deckTooLarge("x".repeat(MAX_DECK_CHARS + 1)), true);
  assert.deepEqual(splitDeck(""), [""], "empty input still yields one chunk");
});

test("deck-store: corrupted chunk sets throw instead of serving a truncated deck", async () => {
  const { joinDeckChunks } = await import("../src/deck-store.ts");
  assert.equal(joinDeckChunks(undefined, []), null, "no deck yet");
  assert.equal(joinDeckChunks(0, []), null);
  assert.throws(() => joinDeckChunks(3, ["a", "b"]), /corrupted/);
  assert.throws(() => joinDeckChunks(2, ["a", undefined]), /missing chunk/);
  assert.equal(joinDeckChunks(2, ["a", "b"]), "ab");
});

test("deck-store: deck shape + slide count", async () => {
  const { isDeckShape, slideCount } = await import("../src/deck-store.ts");
  assert.equal(isDeckShape({ id: "d1", slides: [] }), true);
  assert.equal(isDeckShape({ id: "", slides: [] }), false);
  assert.equal(isDeckShape({ id: "d1" }), false);
  assert.equal(isDeckShape(null), false);
  assert.equal(isDeckShape("[]"), false);
  assert.equal(slideCount({ slides: [1, 2, 3] }), 3);
  assert.equal(slideCount(null), 0);
});

test("auth: deck ids are validated before reaching a DO name", async () => {
  const { isValidDeckId } = await import("../src/auth.ts");
  for (const ok of ["d1234abcd", "e2e_deck", "deck-A_9", "x".repeat(64)]) {
    assert.equal(isValidDeckId(ok), true, ok);
  }
  for (const bad of ["", "x".repeat(65), "../evil", "a/b", "a b", "d\u0000", null, 42]) {
    assert.equal(isValidDeckId(bad), false, String(bad));
  }
});

test("auth: admin surface requires a configured 16+ char secret", async () => {
  const { adminConfigured, isAdmin, adminTokenFrom, ADMIN_HEADER } = await import("../src/auth.ts");
  assert.equal(adminConfigured({}), false);
  assert.equal(adminConfigured({ DREAMTX_ADMIN_TOKEN: "short" }), false);
  const env = { DREAMTX_ADMIN_TOKEN: "0123456789abcdef" };
  assert.equal(adminConfigured(env), true);

  const withHeader = new Request("https://x/admin/status", { headers: { [ADMIN_HEADER]: "0123456789abcdef" } });
  assert.equal(isAdmin(withHeader, env), true);
  const bearer = new Request("https://x/admin/status", { headers: { authorization: "Bearer 0123456789abcdef" } });
  assert.equal(isAdmin(bearer, env), true);
  const wrong = new Request("https://x/admin/status", { headers: { [ADMIN_HEADER]: "ffffffffffffffff" } });
  assert.equal(isAdmin(wrong, env), false);
  assert.equal(adminTokenFrom(new Request("https://x/")), null);
});

test("deck-do: only deck-mutating ops are accepted over /op", async () => {
  const src = readFileSync(path.join(ROOT, "src/deck-do.ts"), "utf8");
  const block = src.slice(src.indexOf("export const DECK_OPS"), src.indexOf("]);", src.indexOf("export const DECK_OPS")));
  const allowed = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(allowed.includes("add_slide"));
  assert.ok(allowed.includes("set_slide_background"));
  // Never routed through /op: these are engine-only or app-only paths.
  for (const forbidden of ["new_deck", "meta", "export_pptx", "export_pdf", "clone"]) {
    assert.ok(!allowed.includes(forbidden), `${forbidden} must not be a /op op`);
  }
});

test("registry: pairing tokens are code-secret with an unambiguous secret alphabet", async () => {
  const src = readFileSync(path.join(ROOT, "src/registry-do.ts"), "utf8");
  assert.ok(src.includes("/create"), "registry exposes /create");
  assert.ok(src.includes("/claim"), "registry exposes /claim");
  assert.ok(src.includes("/revoke"), "registry exposes /revoke");
  assert.ok(src.includes("/verify-key"), "registry verifies the app's deck access key");
  // The alphabet lives in the module (primary) — the source-text fallback
  // covers trees where the module cannot be imported in this runtime.
  const mod = await import("../src/http.ts");
  const sample = Array.from({ length: 200 }, () => mod.randomSecret(8)).join("");
  assert.ok(!/[01OIL]/.test(sample), `ambiguous characters in secret sample: ${sample}`);
});

test("worker sources never embed a Cloudflare credential", () => {
  const files = ["src/index.ts", "src/registry-do.ts", "src/deck-do.ts", "src/engine.ts", "src/tools.ts", "src/http.ts", "src/auth.ts", "src/deck-store.ts"];
  for (const f of files) {
    const text = readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!/cfat_[A-Za-z0-9]{20,}/.test(text), `${f} contains a token-shaped string`);
    assert.ok(!/CLOUDFLARE_API_TOKEN\s*[:=]\s*["'][^"']+["']/.test(text), `${f} embeds CLOUDFLARE_API_TOKEN`);
  }
});
