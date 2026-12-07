// Vercel Function entry point for the ForgeOps HTTP API: the only file in api/, so the only function.
//
// Routing: outside Next.js, Vercel does not treat `[...name].js` as a catch-all (every bracketed segment matches
// exactly one path segment), so no file name can receive `/api/v1/...`. Instead, the root vercel.json rewrites
// every `/api/<rest>` request here (`/api/index`) and carries `<rest>` in the `__forgeops_api_path` query
// parameter; the handler restores the original URL before NestJS routes it (apps/api/src/vercel-routing.ts).
//
// All logic lives in apps/api/src/vercel.ts. This shim only loads the compiled output, because Vercel's own
// TypeScript compile does not keep NestJS decorator metadata; the build command compiles @forgeops/api with
// `tsc` first (see vercel.json and docs/VERCEL_DEPLOYMENT.md). It does not, and must not, start the Control
// Plane Worker (ADR-021).
module.exports = require('../apps/api/dist/vercel.js').handler;
