// Vercel Function entry point for the ForgeOps HTTP API. Vercel treats `[...path]` as a catch-all, so every
// `/api/*` request reaches this file with its original URL (`/api/v1/...`), which the NestJS global prefix expects.
//
// All logic lives in apps/api/src/vercel.ts. This shim only loads the compiled output, because Vercel's own
// TypeScript compile does not keep NestJS decorator metadata; the build command compiles @forgeops/api with
// `tsc` first (see vercel.json and docs/VERCEL_DEPLOYMENT.md). It does not, and must not, start the Control
// Plane Worker (ADR-021).
module.exports = require('../apps/api/dist/vercel.js').handler;
