// Lets plain Node run test files that import `orca/testing`, where Orca is not installed (CI):
//   node --import ./scripts/orca-testing-shim.mjs --test src/remote/*.test.ts
// Needs Node 22.18+ (type stripping). `orca plugin test .` stays the reference runner.
import { registerHooks } from 'node:module'

const source = "export { test } from 'node:test'; export { default as assert } from 'node:assert/strict'"

registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== 'orca/testing') return next(specifier, context)
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  }
})
