# Temporal smoke test

A minimal check that the Temporal TypeScript SDK (1.27.0) works on this machine
against the **local** Temporal CLI dev server (`localhost:7233`, namespace `default`).

One Workflow (`greetingWorkflow`) calls one Activity (`greet`). The Activity has no
side effects and needs no credentials.

## Scope

This is a smoke test only. It is **not**:

- the Control Plane Worker or the Worker Runtime (ADR-021);
- the generic workflow interpreter (ADR-004);
- connected to any ForgeOps module, the database or the Execution module;
- a production or deployment setup.

It is a self-contained npm package. It is not an npm workspace and is not wired into
any application build.

## Run (manually)

Requires Node.js >= 20.3.0 and a running local Temporal dev server
(`temporal server start-dev`), started separately.

```powershell
npm install
npm run build
npm run worker   # terminal 1, stays running until Ctrl+C
npm run client   # terminal 2, starts the Workflow and prints the result
```
