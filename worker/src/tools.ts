/**
 * MCP tool surface — deliberately small. The AI speaks semantics only:
 * archetypes and content, never coordinates. Tools map 1:1 onto engine
 * command ops; the Deck DO owns state and versioning.
 *
 * Two reads answer from the Deck DO's authoritative state instead of an
 * engine run: get_deck (the deck JSON) and deck_status (version, slides,
 * sessions). index.ts intercepts them before any engine command is built —
 * before that, get_deck was mapped onto the pacing op (whose response
 * carries no deck) and deck_status had no mapping at all, so both
 * advertised reads always errored.
 */

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const deckRef = {
  type: "object",
  description: "The current deck state, as returned by create_deck / get_deck. Pass it back unchanged. May be omitted on a paired session — the deck's stored state is used instead.",
};

const arch = { type: "string", enum: ["cover", "agenda", "section", "statement", "stat_wall", "split", "comparison", "chart_hero", "closing", "blank"], description: "An empty-canvas slide — no archetype elements, just the design background; fill it with shapes and overlays." };

export const TOOLS: ToolDef[] = [
  {
    name: "deck_meta",
    description: "List available slide archetypes and deck design families (DNAs). Call this first when planning a deck.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_deck",
    description: "Create a new presentation. Returns the deck state you pass into every other tool.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        family: { type: "string", enum: ["swiss_editorial", "cinematic", "magazine_serif", "bold", "pastel"], description: "Design family. Default swiss_editorial." },
      },
      required: ["title"],
    },
  },
  {
    name: "get_deck",
    description: "Fetch the current deck state: the full deck JSON plus its version, live from the paired session. Pass the deck back into other tools unchanged.",
    inputSchema: { type: "object", properties: { deck: deckRef }, required: ["deck"] },
  },
  {
    name: "add_slide",
    description: "Append a slide with semantic content. The layout engine places everything. Use varied archetypes; the pacing governor flags repetition.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        archetype: arch,
        content: { type: "object", description: "Archetype-specific content: e.g. stat_wall wants {kind:'stat_wall', title, stats:[{value,label}]}." },
      },
      required: ["deck", "archetype"],
    },
  },
  {
    name: "update_slide",
    description: "Replace one slide's content (or archetype).",
    inputSchema: {
      type: "object",
      properties: { deck: deckRef, slide_id: { type: "string" }, archetype: arch, content: { type: "object" } },
      required: ["deck", "slide_id", "archetype", "content"],
    },
  },
  {
    name: "delete_slide",
    description: "Remove a slide by id.",
    inputSchema: { type: "object", properties: { deck: deckRef, slide_id: { type: "string" } }, required: ["deck", "slide_id"] },
  },
  {
    name: "move_slide",
    description: "Reorder a slide to a new index.",
    inputSchema: {
      type: "object",
      properties: { deck: deckRef, slide_id: { type: "string" }, to_index: { type: "number" } },
      required: ["deck", "slide_id", "to_index"],
    },
  },
  {
    name: "deck_pacing",
    description: "Audit deck rhythm (repetition, density runs, missing agenda) and get the suggested next archetype.",
    inputSchema: { type: "object", properties: { deck: deckRef }, required: ["deck"] },
  },
  {
    name: "deck_theme",
    description: "Read the deck's resolved theme: the concrete palette (bg, surface, fg, muted, accent) and font roles for the current family and variant. Read-only — for editing use set_theme_color / set_theme_family / set_variant.",
    inputSchema: { type: "object", properties: { deck: deckRef }, required: ["deck"] },
  },
  {
    name: "deck_variants",
    description: "List colour variants of the deck's design family — each entry has a seed and its palette (bg + accent). Pass a chosen seed to set_variant.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        count: { type: "number", description: "How many variants to list, 1–12. Default 6." },
      },
      required: ["deck"],
    },
  },
  {
    name: "set_variant",
    description: "Apply one design variant: set the deck's DNA seed to a seed from deck_variants. Keeps custom theme colours and slide backgrounds.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        seed: { type: "number", description: "The variant seed from deck_variants." },
      },
      required: ["deck", "seed"],
    },
  },
  {
    name: "set_theme_color",
    description: "Override one theme colour role — bg, surface, fg, muted or accent — with a 6-hex-digit colour (e.g. 1A4FBF; a leading # is tolerated). Omit colour (or pass null) to restore that role to the design default.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        key: { type: "string", enum: ["bg", "surface", "fg", "muted", "accent"] },
        color: { type: "string", description: "Six hex digits. Omit to clear the override." },
      },
      required: ["deck", "key"],
    },
  },
  {
    name: "set_theme_family",
    description: "Switch the deck's whole design family (the look: palette, fonts, motif) — swiss_editorial, cinematic, magazine_serif, bold or pastel, or next_family to cycle. Slide background colours survive the change.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        family: { type: "string", enum: ["swiss_editorial", "cinematic", "magazine_serif", "bold", "pastel", "next_family"] },
      },
      required: ["deck", "family"],
    },
  },
  {
    name: "set_slide_background",
    description: "Set one slide's solid background colour (6 hex digits). Omit colour to clear back to the theme. apply_all paints every slide at once.",
    inputSchema: {
      type: "object",
      properties: {
        deck: deckRef,
        slide_id: { type: "string" },
        color: { type: "string", description: "Six hex digits. Omit to clear." },
        apply_all: { type: "boolean" },
      },
      required: ["deck", "slide_id"],
    },
  },
  {
    name: "set_slide_hide_graphics",
    description: "Hide (or re-show) the theme's background graphics on one slide — a cleaner canvas over the design background.",
    inputSchema: {
      type: "object",
      properties: { deck: deckRef, slide_id: { type: "string" }, hide: { type: "boolean" } },
      required: ["deck", "slide_id", "hide"],
    },
  },
  {
    name: "deck_status",
    description: "Live status: version, slide count, connected editor sessions.",
    inputSchema: { type: "object", properties: { deck: deckRef }, required: ["deck"] },
  },
];

export const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

/** Read-only tools answered from the deck DO's live state, not the engine. */
export const STATE_TOOLS = new Set(["get_deck", "deck_status"]);

/**
 * Convert an MCP tool call into an engine command op.
 *
 * get_deck and deck_status are absent on purpose: index.ts answers them
 * from the deck DO's authoritative /state. Everything else maps 1:1 onto a
 * command.rs op.
 */
export function toolToCommand(name: string, args: Record<string, unknown>): Record<string, unknown> | null {
  const d = (args.deck ?? undefined) as Record<string, unknown> | undefined;
  switch (name) {
    case "deck_meta":
      return { op: "meta" };
    case "create_deck":
      return { op: "new_deck", title: args.title, family: args.family ?? "swiss_editorial" };
    case "add_slide":
      return { op: "add_slide", deck: d, archetype: args.archetype, content: args.content };
    case "update_slide":
      return { op: "update_slide", deck: d, slide_id: args.slide_id, archetype: args.archetype, content: args.content };
    case "delete_slide":
      return { op: "delete_slide", deck: d, slide_id: args.slide_id };
    case "move_slide":
      return { op: "move_slide", deck: d, slide_id: args.slide_id, to_index: args.to_index };
    case "deck_pacing":
      return { op: "pacing", deck: d };
    case "deck_theme":
      return { op: "resolve_dna", deck: d };
    case "deck_variants":
      return { op: "dna_variants", deck: d, count: args.count ?? 6 };
    case "set_variant":
      return { op: "set_dna_variant", deck: d, seed: args.seed };
    case "set_theme_color":
      return { op: "set_dna_palette_color", deck: d, key: args.key, color: args.color ?? null };
    case "set_theme_family":
      return { op: "apply_dna", deck: d, change: args.family };
    case "set_slide_background":
      return { op: "set_slide_background", deck: d, slide_id: args.slide_id, color: args.color ?? undefined, apply_all: args.apply_all ?? false };
    case "set_slide_hide_graphics":
      return { op: "set_slide_hide_graphics", deck: d, slide_id: args.slide_id, hide: args.hide };
    default:
      return null;
  }
}