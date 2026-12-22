/**
 * Lets a test import app modules that import each other, and swap the native ones.
 *
 * Node strips types but resolves like ESM, so `./geo` finds nothing: the app is
 * written for Metro, which adds the extension. And anything that reaches a native
 * module cannot load here at all, so a test names its stand-in with `stub`.
 *
 * Import this first, then load app modules with a dynamic `import()`.
 */
import { registerHooks } from 'node:module';

const stubs = new Map();

/** Replace every import of `specifier`, exactly as written, with `source`. */
export function stub(specifier, source) {
  stubs.set(specifier, `data:text/javascript,${encodeURIComponent(source)}`);
}

registerHooks({
  resolve(specifier, context, next) {
    const url = stubs.get(specifier);
    if (url) return { url, shortCircuit: true };
    if (/^\.{1,2}(\/|$)/.test(specifier) && !/\.(ts|mjs|js|json)$/.test(specifier)) {
      for (const ext of ['.ts', '.js', '/index.ts']) {
        try { return next(specifier + ext, context); } catch { /* try the next one */ }
      }
    }
    return next(specifier, context);
  },
});
