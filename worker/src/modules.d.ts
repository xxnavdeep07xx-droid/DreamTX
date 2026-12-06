/**
 * Ambient module declarations for build artifacts.
 *
 * `worker/wasm/` is produced by `npm run build:wasm` (wasm-pack, --target web)
 * and is deliberately NOT committed. These declarations therefore live in
 * their own AMBIENT file (no top-level import/export — otherwise TypeScript
 * treats the file as a module and the `declare module` blocks stop applying
 * globally; that exact mistake lived in env.d.ts and made `tsc --noEmit`
 * fail in every checkout before the wasm build).
 *
 * Once `wasm/dreamtx.d.ts` exists, TypeScript prefers the real module type
 * for the .js import; the wildcard stays as the safe fallback for a clean
 * checkout and for the bundler's `.wasm` import.
 */

declare module "*dreamtx.js" {
  /** wasm-pack `--target web` init: instantiates the bundled module. */
  export default function init(module_or_path?: unknown): Promise<unknown>;
  /** The engine's JSON-in/JSON-out command protocol. */
  export function command(req: string): string;
}

declare module "*.wasm" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
