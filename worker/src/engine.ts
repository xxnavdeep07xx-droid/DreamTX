/**
 * Engine bridge. The dream is ONE engine everywhere: the Rust deck-core
 * compiled to wasm, called from this Worker with the exact same JSON command
 * protocol the Flutter app speaks over FFI.
 *
 * The wasm module is bundled: `npm run build:wasm` (wasm-pack --target web)
 * compiles deck-core into worker/wasm/, the generated JS glue is imported
 * below, and [ensureEngine] wires it up exactly once per isolate. Until the
 * glue is present the structural commands fall back to a tiny pure-TS
 * mirror so the core deck flow stays exercisable end-to-end even in a
 * checkout without a Rust toolchain — but that fallback is observable
 * ([engineModeNow], /health, a console.warn on init failure), never silent.
 * Layout/export/pacing and the design/DNA ops require the real resolver, so
 * they report a clean error until the wasm engine is built.
 */
import init, { command as wasmCommand } from "../wasm/dreamtx.js";
import wasmModule from "../wasm/dreamtx_bg.wasm";
import type { Json } from "./env";

export interface EngineResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

let wasmCommand_: ((req: string) => string) | null = null;

export function setWasm(fn: (req: string) => string): void {
  wasmCommand_ = fn;
}

export function wasmAvailable(): boolean {
  return wasmCommand_ !== null;
}

export type EngineMode = "wasm" | "wasm-stub" | "ts-fallback";

/** How many times a failed init is retried per isolate before backing off. */
const INIT_ATTEMPTS_PER_REQUEST = 3;
/** Don't retry a hard failure more often than this (ms of isolate time). */
const RETRY_COOLDOWN_MS = 30_000;

let engineInit: Promise<EngineMode> | null = null;
let lastFailureAt = 0;

/**
 * Initialize the Rust wasm engine, at most once successfully per isolate.
 *
 * Safe to await from every request (concurrent callers share the single
 * init) and from the Deck Durable Object. A failed init logs a warning and
 * leaves the TS fallback active — visibly, via [engineModeNow] and /health.
 *
 * A failure is NOT permanent: the next request after a 30 s cooldown retries
 * up to [INIT_ATTEMPTS_PER_REQUEST] times. Before this, one transient
 * instantiation error (memory pressure on a cold start) pinned the isolate
 * to the fallback for its whole lifetime, and every design/export op errored
 * until a redeploy.
 */
export function ensureEngine(): Promise<EngineMode> {
  if (engineInit) return engineInit;
  if (lastFailureAt && Date.now() - lastFailureAt < RETRY_COOLDOWN_MS) {
    return Promise.resolve(engineModeNow());
  }
  engineInit = (async () => {
    for (let attempt = 1; attempt <= INIT_ATTEMPTS_PER_REQUEST; attempt++) {
      try {
        await init(wasmModule);
        setWasm((req: string) => wasmCommand(req));
        // A wasm-pack web build exports `command`; the checked-in dev stub
        // does too, but a real deck-core answers `meta` with the engine's
        // own archetype list. Probe it so /health never claims "Rust" when
        // the stub is bundled (local dev only — CI/deploy always build wasm).
        const real = probeRealEngine(wasmCommand);
        if (real) {
          console.log(`[dreamtx-engine] Rust wasm engine ready (deck-core, attempt ${attempt})`);
          return "wasm" as const;
        }
        console.warn(
          "[dreamtx-engine] wasm module is the LOCAL DEV STUB (no Rust engine). " +
            "Structural ops work; design/export ops are refused. Run `npm run build:wasm`.",
        );
        return "wasm-stub" as const;
      } catch (e) {
        console.warn(
          `[dreamtx-engine] wasm init attempt ${attempt}/${INIT_ATTEMPTS_PER_REQUEST} failed:`,
          String(e),
        );
        if (attempt < INIT_ATTEMPTS_PER_REQUEST) {
          await new Promise((r) => setTimeout(r, 50 * attempt));
        }
      }
    }
    lastFailureAt = Date.now();
    console.warn("[dreamtx-engine] wasm init failed — TS fallback active (will retry)");
    return "ts-fallback" as const;
  })().finally(() => {
    // Only clear the memo after a failure so success stays memoized; a
    // successful init is never re-run (wasm-compiled modules are ignored
    // after the first instantiation).
    if (!wasmAvailable()) engineInit = null;
  });
  return engineInit;
}

let realEngine = false;

/** True when the bundled wasm is a real deck-core (not the dev stub). */
export function engineIsReal(): boolean {
  return realEngine;
}

/**
 * The stub answers `meta` structurally but has no `dna_variants` op, which
 * only the real core implements. A one-command probe is the cheapest honest
 * distinction available without building a version handshake into the core.
 */
function probeRealEngine(command: (req: string) => string): boolean {
  try {
    const probe = JSON.parse(command(JSON.stringify({ op: "meta" }))) as Record<string, unknown>;
    if (probe.ok !== true) return false;
    const families = probe.families;
    if (!Array.isArray(families) || families.length < 5) return false;
    // The real core's meta payload is richer than the stub's; the stub also
    // returns ok, so require the real shapes the MCP design surface relies on.
    const variants = JSON.parse(
      command(JSON.stringify({ op: "dna_variants", deck: { id: "probe", title: "p", version: 1, dna: { family: "swiss_editorial", seed: 1 }, slides: [] }, count: 1 })),
    ) as Record<string, unknown>;
    realEngine = variants.ok === true;
    return realEngine;
  } catch {
    return false;
  }
}

/** Which engine is answering commands in this isolate right now. */
export function engineModeNow(): EngineMode {
  return !wasmAvailable() ? "ts-fallback" : realEngine ? "wasm" : "wasm-stub";
}

export async function runCommand(cmd: Record<string, Json>): Promise<EngineResult> {
  if (wasmCommand_) {
    try {
      const resp = JSON.parse(wasmCommand_(JSON.stringify(cmd))) as Record<
        string,
        unknown
      >;
      // The Rust core answers FLAT: { ok, deck?, layout?, ... } / { ok:false,
      // error }. The TS fallback wraps its payload in `data`. Normalize the
      // wasm shape into the EngineResult contract so callers never see two
      // different response grammars.
      if (resp.ok === true) {
        const data = { ...(resp as Record<string, unknown>) };
        delete data.ok;
        return (Object.keys(data).length > 0
          ? { ok: true, data }
          : { ok: true }) as EngineResult;
      }
      return {
        ok: false,
        error: String(resp.error ?? "engine reported failure without an error"),
      };
    } catch (e) {
      return { ok: false, error: `engine crashed: ${String(e)}` };
    }
  }
  return tsFallback(cmd);
}

// ---- pure-TS structural fallback (M0) -------------------------------------

const ARCHETYPES = new Set([
  "cover", "agenda", "section", "statement", "stat_wall",
  "split", "comparison", "chart_hero", "closing", "blank",
]);

interface SlideLike {
  id: string;
  [k: string]: Json | undefined;
}

interface DeckLike {
  id: string;
  title: string;
  version: number;
  dna: { family: string; seed: number };
  slides: SlideLike[];
}

function asDeck(v: Json | undefined): DeckLike | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const d = v as unknown as DeckLike;
  return Array.isArray(d.slides) && typeof d.id === "string" && typeof d.version === "number" ? d : null;
}

/**
 * Mirror of deck-core's default_content: the engine owns slide defaults, so
 * `add_slide` with no content is valid. Shapes must match the Rust serde
 * variants exactly — a lenient fallback would pass tests the real engine
 * rejects ("missing field `text`"), which is how `add_slide` with an empty
 * content object slipped through. Only the fields the fallback needs to keep
 * the deck structurally valid are modeled here; the real engine fills the
 * rest on the next wasm-served call.
 */
function defaultContent(archetype: string, title: string): Record<string, Json> {
  switch (archetype) {
    case "cover":
      return { kind: "cover", title };
    case "agenda":
      return { kind: "agenda", title: "Agenda", items: ["First topic", "Second topic"] };
    case "section":
      return { kind: "section", index: 1, title: "Section" };
    case "statement":
      return { kind: "statement", text: "One idea per slide." };
    case "stat_wall":
      return { kind: "stat_wall", stats: [{ value: "42%", label: "of something that matters" }] };
    case "split":
      return { kind: "split", title: "Title", bullets: ["Point one", "Point two"] };
    case "comparison":
      return {
        kind: "comparison",
        left: { title: "Option A", points: ["pro"] },
        right: { title: "Option B", points: ["pro"] },
      };
    case "chart_hero":
      return {
        kind: "chart_hero",
        title: "Trend",
        chart: {
          kind: "bar",
          categories: ["Q1", "Q2", "Q3"],
          series: [{ name: "value", values: [1, 2, 3] }],
        },
      };
    case "closing":
      return { kind: "closing", title: "Thank you" };
    case "blank":
      return {};
    default:
      return { kind: archetype };
  }
}

function slideId(deckId: string, count: number): string {
  return `s_${deckId.slice(0, 6)}_${count + 1}_${Math.random().toString(36).slice(2, 7)}`;
}

function tsFallback(cmd: Record<string, Json>): EngineResult {
  const op = String(cmd.op ?? "");
  const deck = asDeck(cmd.deck);
  switch (op) {
    case "meta":
      return {
        ok: true,
        data: {
          archetypes: [...ARCHETYPES],
          families: ["swiss_editorial", "cinematic", "magazine_serif", "bold", "pastel"],
        },
      };
    case "new_deck": {
      const title = typeof cmd.title === "string" && cmd.title ? cmd.title : "Untitled";
      const family = typeof cmd.family === "string" ? cmd.family : "swiss_editorial";
      const id = `d${Math.random().toString(16).slice(2, 10)}`;
      const deckOut: DeckLike = {
        id,
        title,
        version: 1,
        dna: { family, seed: Date.now() },
        slides: [
          { id: slideId(id, 0), archetype: "cover", content: defaultContent("cover", title) },
        ],
      };
      return { ok: true, data: { deck: deckOut } };
    }
    case "add_slide": {
      if (!deck) return { ok: false, error: "invalid deck" };
      const archetype = String(cmd.archetype ?? "");
      if (!ARCHETYPES.has(archetype)) return { ok: false, error: `unknown archetype '${archetype}'` };
      const title = asDeck(cmd.deck)?.title ?? "Untitled";
      const slide: SlideLike = {
        id: slideId(deck.id, deck.slides.length),
        archetype,
        // Omitted content is legal (the engine defaults it). An explicit but
        // wrong content object is NOT silently repaired — parity with the
        // Rust path, which rejects it with "content mismatch for <archetype>".
        content:
          cmd.content === undefined || cmd.content === null
            ? defaultContent(archetype, title)
            : (cmd.content as Record<string, Json>),
      };
      deck.slides = [...deck.slides, slide];
      deck.version += 1;
      return { ok: true, data: { deck } };
    }
    case "update_slide": {
      if (!deck) return { ok: false, error: "invalid deck" };
      const idx = deck.slides.findIndex((s) => s.id === cmd.slide_id);
      if (idx < 0) return { ok: false, error: "slide not found" };
      const archetype = String(cmd.archetype ?? deck.slides[idx].archetype ?? "");
      const content = cmd.content;
      if (typeof content !== "object" || content === null) return { ok: false, error: "content required" };
      deck.slides[idx] = { id: String(cmd.slide_id), archetype, content: content as Record<string, Json> };
      deck.version += 1;
      return { ok: true, data: { deck } };
    }
    case "delete_slide": {
      if (!deck) return { ok: false, error: "invalid deck" };
      const before = deck.slides.length;
      deck.slides = deck.slides.filter((s) => s.id !== cmd.slide_id);
      if (deck.slides.length === before) return { ok: false, error: "slide not found" };
      deck.version += 1;
      return { ok: true, data: { deck } };
    }
    case "move_slide": {
      if (!deck) return { ok: false, error: "invalid deck" };
      const idx = deck.slides.findIndex((s) => s.id === cmd.slide_id);
      const to = Number(cmd.to_index);
      if (idx < 0 || !Number.isInteger(to) || to < 0 || to >= deck.slides.length) {
        return { ok: false, error: "slide or index out of range" };
      }
      const [s] = deck.slides.splice(idx, 1);
      deck.slides.splice(to, 0, s);
      deck.version += 1;
      return { ok: true, data: { deck } };
    }
    // Design/DNA ops need the real resolver (palettes, families, variants):
    // the fallback is structural only and says so instead of faking values.
    case "get_layout":
    case "pacing":
    case "export_pptx":
    case "export_pdf":
    case "resolve_dna":
    case "set_dna_palette_color":
    case "apply_dna":
    case "dna_variants":
    case "set_dna_variant":
    case "set_slide_background":
    case "set_slide_hide_graphics":
      return {
        ok: false,
        error: "This operation needs the Rust wasm engine, which is not bundled in this checkout — run npm run build:wasm first.",
      };
    default:
      return { ok: false, error: `unknown op '${op}'` };
  }
}