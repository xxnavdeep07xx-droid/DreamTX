/**
 * Pairing Registry Durable Object.
 *
 * One global DO (idFromName("global")) holding:
 *   pairingCode -> { deckId, pairingKey, secret, expiresAt, attempts, createdAt }
 *
 * Two credentials come out of one pairing:
 *
 *  1. **The pairing token** — `<4-digit code>-<8-char secret>`, lives in the
 *     MCP URL (`/p/<code>-<secret>/mcp`). No OAuth needed for clients that
 *     cannot send headers; the URL *is* the credential.
 *  2. **The deck access key** — a 32-char base64url key minted here, returned
 *     to the app in the `/pair` response. It authenticates the app's own
 *     sync surface (`/decks/<id>/init|state|op|ws`) and is minted with
 *     WebCrypto. Without it, deck ids (which are short and never secret)
 *     would be enough to read and write someone's deck.
 *
 * TTL is lazy: claims check expiry at read time; nothing bills while idle.
 * A revoked pairing is refused immediately, which is the app-side kill
 * switch for a leaked MCP URL.
 */

import { json, randomDigits, randomKey, randomSecret, readJson, timingSafeEqual } from "./http";

const DEFAULT_TTL_MINUTES = 15;
const MAX_TTL_MINUTES = 24 * 60;
const MAX_ATTEMPTS = 5;
const MAX_PAIRINGS = 500;

interface Pairing {
  deckId: string;
  code: string;
  /** The app's deck access key (32 base64url chars). */
  pairingKey: string;
  secret: string;
  expiresAt: number;
  attempts: number;
  claimed: boolean;
  createdAt: number;
}

interface RegistryState {
  pairings: Record<string, Pairing>; // keyed by code (the human part)
  /** deckId -> pairing code, so one deck keeps at most one live pairing. */
  byDeck: Record<string, string>;
}

function emptyState(): RegistryState {
  return { pairings: {}, byDeck: {} };
}

export class PairingRegistry implements DurableObject {
  private state: RegistryState = emptyState();
  private loaded = false;

  constructor(private ctx: DurableObjectState, private env: unknown) {
    void this.env;
    void this.ctx;
  }

  private ttlMs(): number {
    const raw = (this.env as { PAIRING_TTL_MINUTES?: string } | undefined)?.PAIRING_TTL_MINUTES;
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_TTL_MINUTES * 60_000;
    return Math.min(minutes, MAX_TTL_MINUTES) * 60_000;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const stored = await this.ctx.storage.get<Partial<RegistryState>>("state");
    if (stored) {
      this.state = {
        pairings: stored.pairings ?? {},
        byDeck: stored.byDeck ?? {},
      };
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await this.ctx.storage.put("state", this.state);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    await this.load();
    await this.sweep();

    if (request.method === "POST" && url.pathname === "/create") {
      const body = await readJson<{ deckId?: string }>(request);
      if (!body?.deckId || typeof body.deckId !== "string") {
        return json({ ok: false, error: "deckId required" }, 400);
      }
      this.revokeDeck(body.deckId);
      if (Object.keys(this.state.pairings).length >= MAX_PAIRINGS) {
        // Evict the oldest entry rather than grow without bound.
        const oldest = Object.values(this.state.pairings).sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) this.revokeCode(oldest.code);
      }
      let code = randomDigits(4);
      while (this.state.pairings[code]) code = randomDigits(4);
      const secret = randomSecret(8);
      const pairingKey = randomKey(24);
      const now = Date.now();
      const ttlMs = this.ttlMs();
      this.state.pairings[code] = {
        deckId: body.deckId,
        code,
        pairingKey,
        secret,
        expiresAt: now + ttlMs,
        attempts: 0,
        claimed: false,
        createdAt: now,
      };
      this.state.byDeck[body.deckId] = code;
      await this.save();
      return json({
        ok: true,
        code,
        secret,
        token: `${code}-${secret}`,
        pairingKey,
        deckKey: pairingKey, // alias kept for older clients
        expiresInMs: ttlMs,
      });
    }

    // Resolve a full token (code-secret) to its deck. Burns an attempt on
    // failure so typing wrong codes can't brute-force the secret.
    if (request.method === "POST" && url.pathname === "/claim") {
      const body = await readJson<{ token?: string }>(request);
      const token = String(body?.token ?? "");
      const [code, secret] = token.split("-");
      const p = code ? this.state.pairings[code] : undefined;
      if (!p || p.expiresAt < Date.now()) {
        return json({ ok: false, error: "pairing expired or unknown — generate a new code in the app" }, 404);
      }
      if (!secret || !timingSafeEqual(secret, p.secret)) {
        p.attempts += 1;
        if (p.attempts >= MAX_ATTEMPTS) {
          this.revokeCode(code);
          await this.save();
          return json({ ok: false, error: "too many failed attempts — pairing invalidated" }, 403);
        }
        await this.save();
        return json({ ok: false, error: "invalid pairing token" }, 401);
      }
      p.claimed = true;
      await this.save();
      // The deck key rides back to the Worker (never to the AI client): the
      // MCP layer forwards it internally so the paired AI's writes pass the
      // Deck DO's key check. The AI holds the pairing token, not this key.
      return json({
        ok: true,
        deckId: p.deckId,
        deckKey: p.pairingKey,
        claimed: true,
        expiresInMs: p.expiresAt - Date.now(),
      });
    }

    // Verify the app's deck access key for a write/read on its own deck.
    if (request.method === "POST" && url.pathname === "/verify-key") {
      const body = await readJson<{ deckId?: string; key?: string }>(request);
      const deckId = body?.deckId ?? "";
      const key = body?.key ?? "";
      const code = this.state.byDeck[deckId];
      const p = code ? this.state.pairings[code] : undefined;
      if (!p || p.expiresAt < Date.now()) {
        return json({ ok: false, error: "deck access key expired — re-pair in the app" }, 401);
      }
      if (!timingSafeEqual(key, p.pairingKey)) {
        return json({ ok: false, error: "invalid deck access key" }, 401);
      }
      return json({ ok: true, deckId, expiresInMs: p.expiresAt - Date.now() });
    }

    if (request.method === "POST" && url.pathname === "/revoke") {
      const body = await readJson<{ deckId?: string; token?: string }>(request);
      if (body?.deckId) this.revokeDeck(body.deckId);
      if (body?.token) {
        const code = String(body.token).split("-")[0];
        if (code) this.revokeCode(code);
      }
      await this.save();
      return json({ ok: true });
    }

    if (request.method === "GET" && url.pathname === "/stats") {
      return json({
        ok: true,
        pairings: Object.keys(this.state.pairings).length,
        decks: Object.keys(this.state.byDeck).length,
      });
    }

    return json({ ok: false, error: "not found" }, 404);
  }

  /** Drop a pairing by code, keeping `byDeck` consistent. */
  private revokeCode(code: string): void {
    const pairing = this.state.pairings[code];
    delete this.state.pairings[code];
    if (pairing && this.state.byDeck[pairing.deckId] === code) {
      delete this.state.byDeck[pairing.deckId];
    }
  }

  /** Drop any live pairing for a deck (one deck, one pairing). */
  private revokeDeck(deckId: string): void {
    const code = this.state.byDeck[deckId];
    if (code) {
      this.revokeCode(code);
      return;
    }
    for (const [c, p] of Object.entries(this.state.pairings)) {
      if (p.deckId === deckId) delete this.state.pairings[c];
    }
  }

  /** Drop expired pairings; report how many went (for /admin/status). */
  private expired(): number {
    const now = Date.now();
    const gone: string[] = [];
    for (const [code, p] of Object.entries(this.state.pairings)) {
      if (p.expiresAt < now) gone.push(code);
    }
    for (const code of gone) this.revokeCode(code);
    return gone.length;
  }

  /** Lazy TTL sweep; persists only when something changed. */
  private async sweep(): Promise<void> {
    if (this.expired() > 0) await this.save();
  }
}

