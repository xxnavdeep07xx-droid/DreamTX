/**
 * ESM resolve hook: let Node import the worker's TypeScript sources as-is.
 *
 * wrangler's bundler (and tsc's `moduleResolution: bundler`) accept
 * extensionless imports like `./http`; Node's ESM loader does not. Rather
 * than change production import style for the sake of tests, tests load the
 * sources through this hook, which appends `.ts` when the specifier is
 * extensionless and relative.
 *
 * Used via: node --experimental-strip-types --import ./test/ts-resolve.mjs ...
 */
import { register } from "node:module";

register(
  "data:text/javascript," +
    encodeURIComponent(`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier.startsWith(".") && !/\\.[a-z0-9]+$/i.test(specifier)) {
          try {
            return await nextResolve(specifier + ".ts", context);
          } catch {
            // fall through to the default resolution below
          }
        }
        return nextResolve(specifier, context);
      }
    `),
  import.meta.url,
);
