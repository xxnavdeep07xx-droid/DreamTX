/**
 * Auth primitives for the worker's two trust boundaries.
 *
 * 1. **Deck sync (`/decks/*`)** — the app proves it owns a deck with the
 *    per-deck access key the pairing registry mints at pairing time. Deck
 *    IDs are short and never secret; without this, anyone who learns a deck
 *    id could rewrite it or watch it live.
 * 2. **Server admin (`/admin/*`)** — optional `DREAMTX_ADMIN_TOKEN` secret.
 *    When the secret is unset the admin surface is simply absent (404), so a
 *    deployment that never configures it cannot accidentally expose it.
 *
 * The MCP surface is NOT here: its credential is the pairing URL itself
 * (`/p/<code>-<secret>/mcp`), which the registry verifies per request.
 */

import type { Env } from "./env";
import { timingSafeEqual } from "./http";

export const DECK_KEY_HEADER = "x-dreamtx-deck-key";
export const ADMIN_HEADER = "x-admin-token";

/** The deck access key the app sent, if any. */
export function deckKeyFrom(request: Request): string | null {
  const key = request.headers.get(DECK_KEY_HEADER)?.trim();
  return key ? key : null;
}

/** Admin token from either `X-Admin-Token` or `Authorization: Bearer`. */
export function adminTokenFrom(request: Request): string | null {
  const direct = request.headers.get(ADMIN_HEADER)?.trim();
  if (direct) return direct;
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Is `DREAMTX_ADMIN_TOKEN` configured for this deployment? */
export function adminConfigured(env: Env): boolean {
  return typeof env.DREAMTX_ADMIN_TOKEN === "string" && env.DREAMTX_ADMIN_TOKEN.length >= 16;
}

/** Constant-time admin check. Unconfigured ⇒ never authorized. */
export function isAdmin(request: Request, env: Env): boolean {
  if (!adminConfigured(env)) return false;
  const provided = adminTokenFrom(request);
  if (!provided) return false;
  return timingSafeEqual(provided, env.DREAMTX_ADMIN_TOKEN as string);
}

/**
 * Validate a caller-supplied deck id.
 *
 * Deck ids come from the engine (`d` + 8 hex) but the app, tests and future
 * clients may send other shapes (letters, digits, `_`, `-`, up to 64 chars).
 * Everything else is rejected before it reaches a Durable Object name, so a
 * crafted id cannot smuggle path segments or unbounded input into routing.
 */
export function isValidDeckId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}
