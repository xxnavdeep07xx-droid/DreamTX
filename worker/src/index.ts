/**
 * DreamTX Worker — public surface.
 *
 * Routes
 *   GET  /health                        liveness + engine identity (no auth)
 *   GET  /admin/status                  server-level stats (DREAMTX_ADMIN_TOKEN)
 *   POST /pair                 {deckId}  → pairing token + deck access key
 *   POST /pair/revoke          {deckId}  kill switch for a leaked MCP URL
 *   POST /p/<code>-<secret>/mcp         MCP over Streamable HTTP (POST JSON-RPC)
 *   *    /decks/<id>/init|state|op|event key-gated sync surface (Deck DO)
 *   GET  /decks/<id>/ws                 key-gated live socket (Deck DO)
 *
 * Trust model
 *   - The MCP URL is a credential: /p/<code>-<secret>/mcp is verified by the
 *     pairing registry on every request; no OAuth needed.
 *   - Deck sync is gated by the per-deck access key minted at pairing time.
 *     Deck ids themselves are short and never secret.
 *   - /admin/* only exists when DREAMTX_ADMIN_TOKEN is configured.
 *
 * Statelessness: sessions live in the deck's Durable Object, so any isolate
 * can serve any request; the wasm engine is initialized per isolate.
 */

import { PairingRegistry } from "./registry-do";
import { DeckDO } from "./deck-do";
import { TOOLS, STATE_TOOLS, toolToCommand } from "./tools";
import { ensureEngine, engineModeNow, runCommand } from "./engine";
import { adminConfigured, DECK_KEY_HEADER, isAdmin, isValidDeckId } from "./auth";
import type { Env, Json, RpcRequest, RpcResponse } from "./env";

export { PairingRegistry, DeckDO };

const MCP_PROTOCOL_VERSION = "2025-03-26";
const SERVER_VERSION = "0.2.0";
const MAX_RPC_BODY_BYTES = 1024 * 1024;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight — needed by browser-based MCP clients and the docs page.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(request) });
    }

    try {
      return await route(request, env, url);
    } catch (e) {
      // Never leak a stack trace to a client; make the failure observable.
      console.error("[dreamtx] unhandled request error:", String(e));
      return out(jsonBody({ ok: false, error: "internal error" }, 500), request);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === "/" || path === "/index.html") {
    return out(landingResponse(), request);
  }

  // ---- health (no engine init: health must answer even when the engine
  // is broken — that is what makes it useful) -----------------------------
  if (path === "/health") {
    const engine = await ensureEngine();
    return out(
      jsonBody(
        {
          ok: true,
          service: "dreamtx-worker",
          version: SERVER_VERSION,
          mcp: "streamable-http",
          protocolVersion: MCP_PROTOCOL_VERSION,
          engine,
          engineReady: engine !== "ts-fallback",
          engineReal: engine === "wasm",
          bindings: { registry: Boolean(env.REGISTRY), decks: Boolean(env.DECKS) },
          admin: adminConfigured(env),
        },
        200,
      ),
      request,
      { "cache-control": "no-store" },
    );
  }

  // ---- admin status (only when the secret is configured) -----------------
  if (path === "/admin/status") {
    if (!adminConfigured(env)) return notFound(request);
    if (!isAdmin(request, env)) {
      return out(jsonBody({ ok: false, error: "unauthorized" }, 401), request);
    }
    const stats = await registryStats(env);
    return out(
      jsonBody(
        {
          ok: true,
          service: "dreamtx-worker",
          version: SERVER_VERSION,
          engine: engineModeNow(),
          registry: stats,
        },
        200,
      ),
      request,
    );
  }

  // ---- pairing (app-facing) ----------------------------------------------
  if (path === "/pair" && request.method === "POST") {
    if (!env.REGISTRY) return missingBinding(request, "REGISTRY");
    return out(await proxy(env, request, "https://registry/create"), request);
  }
  if (path === "/pair/revoke" && request.method === "POST") {
    if (!env.REGISTRY) return missingBinding(request, "REGISTRY");
    return out(await proxy(env, request, "https://registry/revoke"), request);
  }

  // ---- MCP surface --------------------------------------------------------
  const mcpMatch = path.match(/^\/p\/([0-9A-Z-]+)\/mcp$/i);
  if (mcpMatch) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
    const token = mcpMatch[1];
    const claimed = await claim(env, token);
    if (!claimed.ok) return out(jsonBody({ error: claimed.error }, 401), request);
    const deckId = claimed.deckId!;
    const deckKey = claimed.deckKey;

    if (request.method === "DELETE") return new Response(null, { status: 204, headers: cors(request) });
    if (request.method === "POST") {
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (declared > MAX_RPC_BODY_BYTES) {
        return out(jsonBody({ error: "request body too large" }, 413), request);
      }
      return out(await mcpPost(request, env, deckId, deckKey), request, cors(request));
    }
    if (request.method === "GET") {
      // Stateless server: no server-initiated SSE stream. Live deck
      // streaming happens on the deck DO WebSocket (app route below).
      return out(
        textBody("SSE channel not used; use POST (Streamable HTTP)", 405, { allow: "POST, DELETE" }),
        request,
        cors(request),
      );
    }
    return out(textBody("method not allowed", 405, { allow: "POST, DELETE" }), request, cors(request));
  }

  // ---- deck sync surface (Deck DO) ---------------------------------------
  const deckMatch = path.match(/^\/decks\/([^/]+)(\/.*)?$/);
  if (deckMatch) {
    if (!env.DECKS) return missingBinding(request, "DECKS");
    const deckId = decodeURIComponent(deckMatch[1]);
    if (!isValidDeckId(deckId)) {
      return out(jsonBody({ ok: false, error: "invalid deck id" }, 400), request);
    }
    const sub = deckMatch[2] ?? "/state";
    const stub = env.DECKS.get(env.DECKS.idFromName(deckId));
    // Forward the original request INTACT — method, headers, body. The old
    // string-only forward silently downgraded every POST to GET (so /init,
    // /op and /event answered the DO's own 404 fallback — dead since the
    // M0 scaffold, caught by the e2e flow) and dropped the websocket
    // Upgrade header from /ws. Websocket upgrades keep the header-only
    // form so workerd performs the DO-side handshake.
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      // Pass the DO's 101 through verbatim — a Response at 101 cannot be
      // reconstructed (and must not be: the client socket rides on it).
      return stub.fetch(`https://deck${sub}${url.search}`, { headers: request.headers });
    }
    return out(await stub.fetch(new Request(`https://deck${sub}${url.search}`, request)), request);
  }

  return notFound(request);
}

// ---- MCP JSON-RPC ---------------------------------------------------------

async function mcpPost(request: Request, env: Env, deckId: string, deckKey?: string): Promise<Response> {
  let rpc: RpcRequest;
  try {
    rpc = (await request.json<RpcRequest>()) as RpcRequest;
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (typeof rpc !== "object" || rpc === null || typeof rpc.method !== "string") {
    return rpcError(null, -32600, "invalid request");
  }

  // Notifications (no id): initialized, cancelled — acknowledge silently.
  if (rpc.id === undefined) {
    return new Response(null, { status: 202 });
  }

  switch (rpc.method) {
    case "initialize":
      return rpcResult(rpc.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "dreamtx", version: SERVER_VERSION },
        instructions:
          "Build a presentation deck. Call deck_meta first to see archetypes and design families, " +
          "then create_deck, then add slides with varied archetypes. Every tool answers with the " +
          "updated deck: pass it back unchanged. Read deck_theme before changing design colours.",
      });
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "ping":
      return rpcResult(rpc.id, {});
    case "tools/list":
      return rpcResult(rpc.id, { tools: TOOLS } as unknown as Json);
    case "tools/call": {
      const params = (rpc.params ?? {}) as { name?: string; arguments?: Record<string, Json> };
      const name = String(params.name ?? "");
      if (!TOOLS.some((t) => t.name === name)) {
        return rpcError(rpc.id, -32602, `unknown tool '${name}'`);
      }
      const args = params.arguments ?? {};
      const actor = "ai";

      // Live reads answer from the deck DO's authoritative state — the AI
      // never works off a stale copy.
      if (STATE_TOOLS.has(name)) {
        const stub = env.DECKS!.get(env.DECKS!.idFromName(deckId));
        const resp = await stub.fetch("https://deck/state");
        const state = (await resp.json<Record<string, Json>>()) ?? {};
        if (state.deck === null || state.deck === undefined) {
          return toolText(rpc.id, {
            ok: false,
            error: "no deck is bound to this session yet — open the pairing sheet in the app and create the deck first",
          }, true);
        }
        const payload = name === "deck_status"
          ? { ok: true, version: state.version, slides: state.slides, sessions: state.sessions, log: state.log }
          : { ok: true, version: state.version, deck: state.deck };
        return toolText(rpc.id, payload);
      }

      // Deck-carrying tools run against the deck DO (state + broadcast);
      // stateless tools run the engine directly.
      const needsDeck = name !== "deck_meta" && name !== "create_deck";
      if (needsDeck) {
        const deck = (args as { deck?: Json }).deck;
        const stub = env.DECKS!.get(env.DECKS!.idFromName(deckId));
        const cmd = toolToCommand(name, args as Record<string, unknown>) ?? {};
        // The pairing token authorizes this call; the Worker presents the
        // paired deck key to the DO on the AI's behalf (the AI never sees it).
        const resp = await stub.fetch("https://deck/op", {
          method: "POST",
          headers: deckKey ? { "content-type": "application/json", "x-dreamtx-deck-key": deckKey } : undefined,
          body: JSON.stringify({ command: { ...cmd, deck: deck ?? undefined }, actor }),
        });
        const result = (await resp.json<Record<string, Json>>()) ?? {};
        if (result.ok) {
          // Return the authoritative deck back to the AI so it can pass it
          // through unchanged; `data` alone (e.g. a layout) is not enough.
          const state = await fetchState(env, deckId);
          const data = (result.data ?? {}) as Record<string, Json>;
          const payload = state?.deck ? { ...data, deck: state.deck, version: state.version } : data;
          return toolText(rpc.id, payload);
        }
        return toolText(rpc.id, { error: String(result.error ?? "unknown") }, true);
      }

      const cmd = toolToCommand(name, args as Record<string, unknown>) ?? {};
      const result = await runCommand(cmd as Record<string, Json>);
      if (result.ok) return toolText(rpc.id, result.data ?? {});
      return toolText(rpc.id, { error: String(result.error ?? "unknown") }, true);
    }
    default:
      return rpcError(rpc.id, -32601, `method not found: ${rpc.method}`);
  }
}

function toolText(id: Json | undefined, payload: unknown, isError = false): Response {
  return rpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
    engine: engineModeNow(),
  } as unknown as Json);
}

function rpcResult(id: Json | undefined, result: Json): Response {
  const body: RpcResponse = { jsonrpc: "2.0", id, result };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function rpcError(id: Json | undefined, code: number, message: string): Response {
  const body: RpcResponse = { jsonrpc: "2.0", id, error: { code, message } };
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// ---- helpers ---------------------------------------------------------------

async function fetchState(env: Env, deckId: string): Promise<Record<string, Json> | null> {
  try {
    const stub = env.DECKS!.get(env.DECKS!.idFromName(deckId));
    const resp = await stub.fetch("https://deck/state");
    return (await resp.json<Record<string, Json>>()) ?? null;
  } catch {
    return null;
  }
}

interface Claimed {
  ok: boolean;
  error?: string;
  deckId?: string;
  /** Internal only: forwarded to the Deck DO; never returned to the client. */
  deckKey?: string;
}

async function claim(env: Env, token: string): Promise<Claimed> {
  if (!env.REGISTRY) return { ok: false, error: "pairing registry binding missing" };
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const resp = await stub.fetch("https://registry/claim", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
  return (await resp.json<Claimed>()) ?? { ok: false };
}

async function registryStats(env: Env): Promise<Record<string, Json> | null> {
  if (!env.REGISTRY) return null;
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const resp = await stub.fetch("https://registry/stats");
  return (await resp.json<Record<string, Json>>()) ?? null;
}

/** Forward a request to a registry route, body intact. */
async function proxy(env: Env, request: Request, target: string): Promise<Response> {
  const stub = env.REGISTRY!.get(env.REGISTRY!.idFromName("global"));
  return stub.fetch(
    new Request(target, {
      method: request.method,
      body: await request.text(),
      headers: { "content-type": "application/json" },
    }),
  );
}

function missingBinding(request: Request, name: string): Response {
  console.error(`[dreamtx] binding ${name} is not configured — deploy wrangler.toml migrations`);
  return out(jsonBody({ ok: false, error: `server misconfigured: ${name} binding missing` }, 503), request);
}

function notFound(request: Request): Response {
  return out(jsonBody({ ok: false, error: "not found" }, 404), request);
}

/** Attach CORS + no-store to a response without touching its body. */
function out(resp: Response, request: Request, extra: Record<string, string> = {}): Response {
  const headers = new Headers(resp.headers);
  for (const [k, v] of Object.entries(cors(request))) headers.set(k, v);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  if (!headers.has("cache-control")) headers.set("cache-control", "no-store");
  return new Response(resp.body, { status: resp.status, headers });
}

function cors(request: Request): Record<string, string> {
  const origin = request.headers.get("origin") ?? "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers":
      `content-type, authorization, mcp-protocol-version, ${DECK_KEY_HEADER}, x-admin-token`,
    "access-control-expose-headers": "mcp-session-id",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

function jsonBody(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function textBody(text: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** GET / — one page: what this is, the health probe, and how pairing works. */
function landingResponse(): Response {
  const body = `DreamTX worker v${SERVER_VERSION}

MCP endpoint:   POST /p/<pairing-code>-<secret>/mcp   (Streamable HTTP, JSON-RPC)
Pairing:        POST /pair {"deckId":"<id>"}          (from the DreamTX app)
Health:         GET  /health
Admin status:   GET  /admin/status                    (DREAMTX_ADMIN_TOKEN only)

The pairing URL is a credential — keep it out of logs and issues.
Revoking a pairing in the app makes its URL stop working immediately.
`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

