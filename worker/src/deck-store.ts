/**
 * Deck persistence helpers (pure — unit tested under plain Node).
 *
 * Durable Object storage puts a hard ceiling on a single value's size
 * (128 KiB with the classic KV API; the same conservative bound is kept on
 * SQLite-backed objects). A deck is one JSON document and a busy deck —
 * many slides, many vector objects, components — can legitimately pass that
 * ceiling, which would make `storage.put("deck", deck)` throw and the
 * whole commit silently fail. So the deck is persisted as an ordered list
 * of character chunks:
 *
 *   deck:chunks = 3
 *   deck:p:0    = '<first 64 KiB of JSON>'
 *   deck:p:1    = ...
 *   deck:p:2    = ...
 *
 * Characters, not bytes: JSON.parse round-trips UTF-8 text exactly, and
 * slicing on code units keeps the reassembled string byte-identical.
 */

/** Chunk size in UTF-16 code units: 64 Ki code units is ≤ ~192 KiB UTF-8. */
export const DECK_CHUNK_CHARS = 64 * 1024;

/** Refuse decks above this raw JSON size (bounds DO storage + request body). */
export const MAX_DECK_CHARS = 4 * 1024 * 1024 - 1;

/** Storage keys used by the deck record. */
export const DECK_CHUNKS_KEY = "deck:chunks";
export function deckPartKey(index: number): string {
  return `deck:p:${index}`;
}

/** Split a serialized deck into storage-sized chunks. */
export function splitDeck(json: string, chunkChars = DECK_CHUNK_CHARS): string[] {
  if (chunkChars <= 0) throw new Error("chunk size must be positive");
  if (json.length === 0) return [""];
  const parts: string[] = [];
  for (let i = 0; i < json.length; i += chunkChars) {
    parts.push(json.slice(i, i + chunkChars));
  }
  return parts;
}

/** Is this serialized deck too large to persist? */
export function deckTooLarge(json: string): boolean {
  return json.length > MAX_DECK_CHARS;
}

/** A deck the engine can operate on: object with `id`, `slides[]`. */
export function isDeckShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const deck = value as Record<string, unknown>;
  return typeof deck.id === "string" && deck.id.length > 0 && Array.isArray(deck.slides);
}

/** Number of slides in an arbitrary JSON value (0 when it is not a deck). */
export function slideCount(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const slides = (value as Record<string, unknown>).slides;
  return Array.isArray(slides) ? slides.length : 0;
}

/**
 * Reassemble a deck from stored chunks. A missing count means "no deck yet";
 * a gap in the middle is corruption and throws so the caller can report it
 * instead of serving a truncated deck.
 */
export function joinDeckChunks(
  count: number | undefined | null,
  parts: Array<string | undefined>,
): string | null {
  if (typeof count !== "number" || count <= 0) return null;
  if (parts.length !== count) {
    throw new Error(`deck storage corrupted: expected ${count} chunks, read ${parts.length}`);
  }
  let out = "";
  for (const part of parts) {
    if (typeof part !== "string") throw new Error("deck storage corrupted: missing chunk");
    out += part;
  }
  return out;
}
