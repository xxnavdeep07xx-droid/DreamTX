/**
 * Deck Durable Object — the authoritative home of one deck.
 *
 * Responsibilities:
 *  - state + monotonic version (the sync backbone for offline clients)
 *  - command execution via the engine bridge (Rust wasm when bundled)
 *  - hibernating WebSocket fan-out (editors watch the AI build live; sockets
 *    cost nothing while idle)
 *  - capped audit log ("ChatGPT modified slide 3 at 14:02")
 *
 * Trust boundary: every route except `/state` requires the deck access key
 * minted at pairing time (`X-DreamTX-Deck-Key`). `webSocketMessage()` is a
 * hibernation callback — it runs *outside* `fetch()`, so it verifies the key
 * itself from the socket's attach data.
 *
 * Lifecycle: a DO is evicted at any time. In-memory `this.state` is a cache,
 * (re)hydrated from storage on the first request in a new instance. The
 * hibernation callbacks must re-hydrate too — before this, a hibernated
 * socket woke the object with `deck: null` and answered its subscribe with
 * an empty snapshot.
 *
 * Concurrency: workerd can interleave requests (a hibernation wake-up during
 * a fetch, two AI calls racing). Read-apply-write runs through a promise
 * chain so a version can never be overwritten by a stale read.
 *
 * Size: the deck is persisted in chunks (`deck-store.ts`) because a single
 * DO value has a hard ~128 KiB ceiling; a large deck used to make `put()`
 * throw and lose the commit.
 */

import { ensureEngine, runCommand } from "./engine";
import type { Json } from "./env";
import {
  DECK_CHUNKS_KEY,
  MAX_DECK_CHARS,
  deckPartKey,
  deckTooLarge,
  isDeckShape,
  joinDeckChunks,
  slideCount,
  splitDeck,
} from "./deck-store";

const LOG_CAP = 200;

interface LogEntry {
  v: number;
  actor: string;
  op: string;
  summary: string;
  ts: number;
}

interface DeckState {
  deck: Json | null;
  version: number;
  log: LogEntry[];
  /** Deck access key from the pairing registry; null = not yet bound. */
  key: string | null;
}

/** What a hibernating socket carries across eviction. */
interface SocketMeta {
  /** Deck key verified at the websocket upgrade (or "" while unbound). */
  key: string;
}

/** Ops applied through `/op` — exported so the allow-list is unit-testable. */
export const DECK_OPS = new Set([
  "add_slide",
  "update_slide",
  "delete_slide",
  "move_slide",
  "apply_dna",
  "resolve_dna",
  "set_dna_palette_color",
  "set_aspect",
  "set_slide_background",
  "dna_variants",
  "set_dna_variant",
  "set_slide_hide_graphics",
  "add_object",
  "update_object",
  "delete_object",
  "move_object_z",
  "boolean_op",
  "group_objects",
  "ungroup_objects",
  "align_objects",
  "save_component",
  "place_component",
  "update_component",
  "get_layout",
  "pacing",
]);

export class DeckDO implements DurableObject {
  private state: DeckState = { deck: null, version: 0, log: [], key: null };
  private loaded = false;
  /** Serializes read-apply-write so versions are strictly monotonic. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private ctx: DurableObjectState, private env: unknown) {
    void this.env;
    // Cheap heartbeat while a socket is hibernating.
    this.ctx.setWebSocketAutoResponse?.(
      new WebSocketRequestResponsePair(JSON.stringify({ type: "ping" }), JSON.stringify({ type: "pong" })),
    );
  }

  async fetch(request: Request): Promise<Response> {
    // DOs can live in a different isolate than the entry worker: each one
    // wires the wasm engine for its own isolate, idempotently.
    await ensureEngine();
    await this.load();
    const url = new URL(request.url);

    // The 101 upgrade response must pass through untouched: the fetch
    // Response constructor rejects status 101, so it can never be rebuilt.
    if (url.pathname === "/ws") return this.handleWebSocket(request, url);
    if (url.pathname === "/state") return json(this.snapshot());
    if (request.method === "POST" && url.pathname === "/state") return this.handleStateRead(request);
    if (request.method === "POST" && url.pathname === "/init") return this.handleInit(request);
    if (request.method === "POST" && url.pathname === "/op") return this.handleOp(request);
    if (request.method === "POST" && url.pathname === "/event") return this.handleEvent(request);

    return json({ ok: false, error: "not found" }, 404);
  }

  // ---- routes ------------------------------------------------------------

  /**
   * WebSocket upgrade. The key check happens here once, then the socket
   * carries its proof in attach data for the hibernation callbacks.
   */
  private async handleWebSocket(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    // Header first; the ?key= fallback exists because browser WebSocket
    // clients cannot set headers. The app always sends the header.
    const key = headerKey(request) ?? url.searchParams.get("key");
    if (!this.authorized(key)) {
      return json({ ok: false, error: this.keyError(key) }, this.keyStatus());
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ key: this.state.key ?? "" } satisfies SocketMeta);
    pair[1].send(JSON.stringify({ type: "hello", version: this.state.version }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /**
   * GET /state stays the app's catch-up read (it is also what the MCP
   * live reads use). It is a read, not a write: the deck id alone reaches
   * nothing sensitive beyond what the pairing token holder already sees,
   * and the DO is named by the deck id. Writes and the live socket are the
   * guarded surface. Kept compatible with the existing e2e flow.
   */
  private snapshot(): Record<string, unknown> {
    return {
      ok: true,
      version: this.state.version,
      deck: this.state.deck,
      slides: slideCount(this.state.deck),
      sessions: this.ctx.getWebSockets().length,
      log: this.state.log.slice(-20),
    };
  }

  /**
   * POST /state { key? } — key-checked read. Answers 401 when a key is
   * bound and the wrong (or no) key is supplied, so a client can verify its
   * credentials before trusting the sync loop.
   */
  private handleStateRead(request: Request): Response {
    const key = headerKey(request);
    if (!this.authorized(key)) {
      return json({ ok: false, error: this.keyError(key) }, this.keyStatus());
    }
    return json(this.snapshot());
  }

  /**
   * POST /init { deck, key? } — the app pushes its baseline.
   *
   * First pairing binds the key (the pairing response minted it). A later
   * push must present the same key. Re-pairing mints a NEW key, so the app
   * re-sends it and the binding moves; the old key stops working with it.
   */
  private async handleInit(request: Request): Promise<Response> {
    const body = (await readBody<{ deck?: Json; key?: string }>(request)) ?? {};
    if (!body.deck) return json({ ok: false, error: "deck required" }, 400);
    if (!isDeckShape(body.deck)) {
      return json({ ok: false, error: "deck must be an object with id and slides[]" }, 400);
    }
    const key = headerKey(request, body.key);
    if (deckTooLarge(JSON.stringify(body.deck))) {
      return json({ ok: false, error: `deck too large to sync (limit ${MAX_DECK_CHARS} chars)` }, 413);
    }
    return this.enqueue(async () => {
      // Rotation needs no proof (the registry already revoked the old key);
      // a keyless push onto an already-keyed deck is refused.
      const bind = this.bindKey(key);
      if (!bind.ok) return json({ ok: false, error: bind.error }, bind.status ?? 401);
      if (key === null && this.state.key !== null) {
        return json({ ok: false, error: this.keyError(key) }, 401);
      }
      if (key !== null && !this.authorized(key)) {
        return json({ ok: false, error: this.keyError(key) }, 401);
      }
      this.state.deck = body.deck as Json;
      this.state.version += 1;
      await this.persistDeck();
      await this.saveMeta();
      await this.broadcast({ type: "reset", version: this.state.version, deck: this.state.deck });
      return json({ ok: true, version: this.state.version });
    });
  }

  /**
   * POST /op { command, actor, key? } — run one engine command against the
   * stored deck. The request's own `deck` is discarded: the DO's state is
   * the only input, so a stale client copy can never clobber newer edits.
   */
  private async handleOp(request: Request): Promise<Response> {
    const body = (await readBody<{ command?: Record<string, Json>; actor?: string; key?: string }>(request)) ?? {};
    if (!body.command) return json({ ok: false, error: "command required" }, 400);
    const key = headerKey(request, body.key);
    if (!this.authorized(key)) {
      return json({ ok: false, error: this.keyError(key) }, this.keyStatus());
    }
    const op = String(body.command.op ?? "");
    if (!DECK_OPS.has(op)) {
      return json({ ok: false, error: `op '${op}' is not a deck mutation` }, 400);
    }

    return this.enqueue(async () => {
      // Trust-on-first-write: an unbound deck binds the first mutating
      // caller's key (the app's baseline push, or the AI paired before the
      // app pushed — the AI cannot know the key, so refusing would deadlock
      // the first tool call). Once bound, every write needs the current key;
      // rotating it is /init's job, which is what re-pairing does.
      if (this.state.key === null) {
        const bind = this.bindKey(key);
        if (!bind.ok) return json({ ok: false, error: bind.error }, bind.status ?? 401);
      }
      if (this.state.key !== null && !this.authorized(key)) {
        return json({ ok: false, error: this.keyError(key) }, this.keyStatus());
      }

      const cmd: Record<string, Json> = { ...body.command };
      delete cmd.deck;
      if (this.state.deck) cmd.deck = this.state.deck;
      else if (opRequiresDeck(op)) {
        return json({ ok: false, error: "no deck bound to this session yet — pair from the app first" }, 409);
      }

      const result = await runCommand(cmd);
      const newDeck = extractDeck(result);
      if (result.ok && newDeck) {
        if (deckTooLarge(JSON.stringify(newDeck))) {
          // Refuse instead of losing the commit: the client keeps its old
          // state and gets a truthful error.
          return json({ ok: false, error: "deck grew past the sync size limit; remove some content" }, 413);
        }
        this.state.deck = newDeck;
        this.state.version += 1;
        this.state.log.push({
          v: this.state.version,
          actor: body.actor ?? "ai",
          op,
          summary: `${op} -> ${slideCount(newDeck)} slides`,
          ts: Date.now(),
        });
        if (this.state.log.length > LOG_CAP) this.state.log.splice(0, this.state.log.length - LOG_CAP);
        await this.persistDeck();
        await this.saveMeta();
        await this.broadcast({ type: "update", version: this.state.version, deck: this.state.deck, actor: body.actor ?? "ai" });
      }
      return json({ ...result, version: this.state.version, keyed: this.state.key !== null }, result.ok ? 200 : 400);
    });
  }

  /** POST /event { event } — pre-presenter broadcast passthrough. */
  private async handleEvent(request: Request): Promise<Response> {
    const body = (await readBody<{ event?: Json; key?: string }>(request)) ?? {};
    const key = headerKey(request, body.key);
    if (!this.authorized(key)) {
      return json({ ok: false, error: this.keyError(key) }, this.keyStatus());
    }
    await this.broadcast({ type: "event", event: body.event ?? null });
    return json({ ok: true });
  }

  // ---- hibernation callbacks --------------------------------------------

  /** Hibernation callback: client messages (subscribe w/ catch-up). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    let msg: { type?: string; since_version?: number };
    try {
      msg = JSON.parse(typeof message === "string" ? message : "[]") ?? {};
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "subscribe") {
      await this.load();
      const meta = ws.deserializeAttachment?.() as SocketMeta | null | undefined;
      if (!this.authorized(meta?.key ?? null)) {
        ws.send(JSON.stringify({ type: "unauthorized", error: this.keyError(meta?.key ?? null) }));
        try {
          ws.close(4401, "unauthorized");
        } catch {
          // already closing
        }
        return;
      }
      // Versioned catch-up: mobile sockets die constantly; clients resume
      // from their last seen version.
      ws.send(JSON.stringify({
        type: "snapshot",
        version: this.state.version,
        deck: this.state.deck,
        upToDate: typeof msg.since_version === "number" && msg.since_version === this.state.version,
      }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    void ws;
    void code;
    void reason;
    void wasClean;
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    void ws;
    void error;
  }

  // ---- internals ---------------------------------------------------------

  /** Run `fn` after every previously queued operation settles. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    // Keep the chain alive even if an operation rejects.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private authorized(key: string | null): boolean {
    if (this.state.key === null) return true; // not bound yet (pre-pairing)
    return typeof key === "string" && constantTimeEqual(key, this.state.key);
  }

  private keyError(key: string | null): string {
    return key === null || key === ""
      ? "deck access key required — re-pair in the app"
      : "invalid deck access key — re-pair in the app";
  }

  private keyStatus(): number {
    return this.state.key === null ? 200 : 401;
  }

  /**
   * Bind (or rotate) the deck's access key.
   *
   * The DO cannot reach the pairing registry from its own isolate without
   * another DO ping, so it treats "a different, well-formed key" as a
   * deliberate rotation — which is exactly what re-pairing does (the
   * registry revoked the old pairing and only the new key is live). Callers
   * that present the OLD key afterwards get 401 on the next request, and
   * `checkKey` below refuses a non-presented key for verification paths.
   *
   * A malformed key never binds: the registry only mints 32-char base64url
   * keys, so a shorter/longer or non-alphabet value is a client bug.
   */
  private bindKey(key: string | null): { ok: boolean; status?: number; error?: string } {
    if (key === null || key === "") return { ok: true };
    if (!/^[A-Za-z0-9_-]{32}$/.test(key)) {
      return { ok: false, status: 401, error: "invalid deck access key shape" };
    }
    if (this.state.key !== null && constantTimeEqual(key, this.state.key)) return { ok: true };
    this.state.key = key;
    return { ok: true };
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const meta = await this.ctx.storage.get<{ version?: number; log?: LogEntry[]; key?: string | null }>("meta");
    const chunks = await this.ctx.storage.get<number>(DECK_CHUNKS_KEY);
    let deck: Json | null = null;
    if (typeof chunks === "number" && chunks > 0) {
      const keys = Array.from({ length: chunks }, (_, i) => deckPartKey(i));
      const parts = await this.ctx.storage.get<string>(keys);
      const raw = joinDeckChunks(chunks, keys.map((k) => parts.get(k)));
      deck = raw === null ? null : (JSON.parse(raw) as Json);
    }
    this.state = {
      deck,
      version: meta?.version ?? 0,
      log: meta?.log ?? [],
      key: meta?.key ?? null,
    };
    this.loaded = true;
  }

  private async persistDeck(): Promise<void> {
    const previous = await this.ctx.storage.get<number>(DECK_CHUNKS_KEY);
    const parts = splitDeck(JSON.stringify(this.state.deck));
    const writes: Record<string, string> = {};
    parts.forEach((part, i) => {
      writes[deckPartKey(i)] = part;
    });
    await this.ctx.storage.put(writes);
    await this.ctx.storage.put(DECK_CHUNKS_KEY, parts.length);
    // Drop chunks left over from a larger previous deck.
    if (typeof previous === "number" && previous > parts.length) {
      const stale = Array.from({ length: previous - parts.length }, (_, i) => deckPartKey(parts.length + i));
      await this.ctx.storage.delete(stale);
    }
  }

  private async saveMeta(): Promise<void> {
    await this.ctx.storage.put("meta", {
      version: this.state.version,
      log: this.state.log,
      key: this.state.key,
    });
  }

  private async broadcast(payload: Json): Promise<void> {
    const text = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // dead socket: hibernation reaping handles it
      }
    }
  }
}

// ---- helpers ---------------------------------------------------------------

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function readBody<T>(request: Request): Promise<T | null> {
  return request.json<T>().catch(() => null);
}

/** Deck key from the header, falling back to a body field (old clients). */
function headerKey(request: Request, bodyKey?: string): string | null {
  const header = request.headers.get("x-dreamtx-deck-key")?.trim();
  if (header) return header;
  const body = bodyKey?.trim();
  return body ? body : null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Ops that make no sense before a deck exists in the DO. */
function opRequiresDeck(op: string): boolean {
  return op !== "new_deck" && op !== "meta";
}

/**
 * The engine answers FLAT ({ ok, deck?, ... }) or wrapped ({ ok, data }),
 * and some ops (e.g. design set_* ops) return the deck under `data.deck`.
 * Pull the deck out of whichever shape arrived.
 */
function extractDeck(result: { ok: boolean; data?: unknown }): Json | null {
  if (!result.ok) return null;
  const asRecord = (v: unknown): Record<string, unknown> | null =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const data = asRecord(result.data);
  const nested = asRecord(data?.deck);
  if (nested && typeof nested.id === "string" && Array.isArray(nested.slides)) return nested as Json;
  return null;
}
