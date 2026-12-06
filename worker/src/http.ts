/**
 * Small, runtime-agnostic HTTP helpers.
 *
 * Deliberately dependency-free and portable: every function here also runs
 * under plain Node (unit tests), not only under workerd. That is why the
 * constant-time compare is hand-rolled — `crypto.subtle.timingSafeEqual`
 * exists in Workers but not in older Node, and `crypto.timingSafeEqual`
 * exists in Node but not in Workers.
 */

/** JSON response with the worker's standard headers. */
export function json(obj: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * Compare two strings without short-circuiting on the first difference.
 *
 * Length is compared first (it is not secret in these flows: keys are always
 * 32 chars, admin tokens are padded by the caller), then every remaining
 * character is folded into one accumulator so timing does not reveal the
 * position of the first mismatching byte.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Cryptographically random key, base64url, no padding.
 *
 * 24 bytes → 32 chars, entropy far beyond guessing. Falls back to a
 * Math.random() string only if a runtime somehow lacks WebCrypto — the
 * fallback is logged by the caller's health surface, never silently weak for
 * a production secret (the registry mints keys; see registry-do.ts).
 */
export function randomKey(bytes = 24): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj?.getRandomValues) {
    throw new Error("WebCrypto unavailable: refusing to mint a weak key");
  }
  const buf = new Uint8Array(bytes);
  cryptoObj.getRandomValues(buf);
  return base64url(buf);
}

/** base64url without padding — btoa is present in workerd and Node >= 16. */
export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const encoded =
    typeof btoa === "function" ? btoa(binary) : base64Fallback(binary);
  return encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Last-resort base64 for a runtime with neither btoa nor an encoder. */
function base64Fallback(binary: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < binary.length; i += 3) {
    const a = binary.charCodeAt(i);
    const b = i + 1 < binary.length ? binary.charCodeAt(i + 1) : NaN;
    const c = i + 2 < binary.length ? binary.charCodeAt(i + 2) : NaN;
    const n = (a << 16) | ((b || 0) << 8) | (c || 0);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63];
    out += Number.isNaN(b) ? "=" : alphabet[(n >> 6) & 63];
    out += Number.isNaN(c) ? "=" : alphabet[n & 63];
  }
  return out;
}

/** Random decimal digits, WebCrypto-backed (pairing codes are typed by humans). */
export function randomDigits(n: number): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj?.getRandomValues) throw new Error("WebCrypto unavailable");
  let s = "";
  const buf = new Uint8Array(1);
  while (s.length < n) {
    cryptoObj.getRandomValues(buf);
    // Reject 250..255 to avoid modulo bias.
    if (buf[0] < 250) s += String(buf[0] % 10);
  }
  return s;
}

/** Random string over an unambiguous alphabet (no 0/O, 1/I/L). */
export function randomSecret(n: number): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj?.getRandomValues) throw new Error("WebCrypto unavailable");
  const buf = new Uint8Array(n);
  cryptoObj.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += alphabet[b % alphabet.length];
  return s;
}

/** Read the request body as JSON, returning null instead of throwing. */
export async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

/**
 * CORS headers for the MCP + app surface.
 *
 * Browser-based MCP clients (and the Streamable HTTP spec's own examples)
 * send preflights; server-side clients ignore these headers. The pairing URL
 * is the credential, so a permissive origin does not widen access — an
 * origin still has to know the URL.
 */
export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin") ?? "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization, mcp-protocol-version, x-dreamtx-deck-key, x-admin-token",
    "access-control-expose-headers": "mcp-session-id",
    "access-control-max-age": "86400",
  };
}
