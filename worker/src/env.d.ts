/// Runtime bindings for the DreamTX worker.
///
/// Imported from `./env` as a module, so it also brings the non-secret
/// deploy-time vars and the optional server-admin secret in as one contract.
/// Everything binding-like is optional: unit tests can build an Env stub
/// without a Cloudflare account, and a missing binding fails loudly at use
/// (index.ts answers 503 with a clear message) instead of crashing at boot.
export interface Env {
  /** Pairing registry: token -> deck binding, TTL, attempt counters. */
  REGISTRY?: DurableObjectNamespace;
  /** One Durable Object per deck: authoritative state, version log, WS. */
  DECKS?: DurableObjectNamespace;
  /** Non-secret deploy metadata (WORKER_VERSION, PAIRING_TTL_MINUTES). */
  WORKER_VERSION?: string;
  PAIRING_TTL_MINUTES?: string;
  /**
   * Optional server admin token (wrangler secret `DREAMTX_ADMIN_TOKEN`).
   * When set, server-level reads (`/admin/status`) require it. Never
   * required for the app's pairing flow — pairing alone gates decks.
   */
  DREAMTX_ADMIN_TOKEN?: string;
}

/** JSON value alias used across the MCP + engine boundary. */
export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** Minimal JSON-RPC 2.0 envelope. */
export interface RpcRequest {
  jsonrpc: "2.0";
  id?: Json;
  method: string;
  params?: Record<string, Json>;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id?: Json;
  result?: Json;
  error?: { code: number; message: string; data?: Json };
}
