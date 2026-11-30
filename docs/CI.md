# ForgeOps — Continuous Integration

CI runs the existing test suites with GitHub Actions on GitHub-hosted runners (free for public
repositories; counted against the free minutes quota for private ones). No paid CI infrastructure,
no repository secrets, and no connection to any shared or production database or service.

Workflow: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

## Triggers

- `push` to `main` and every `pull_request`, except changes that touch only Markdown files or `docs/`.
- `workflow_dispatch` (manual run).
- A newer run on the same pull request cancels the older one. Runs on `main` are never cancelled.

## Jobs

| Job | Runs | Infrastructure |
|---|---|---|
| `lint` — Lint (ESLint) | `npm run lint` (every workspace, then the root scripts); independent of the test jobs | none |
| `unit` — Typecheck and unit tests | contracts build, typecheck of every workspace, `typecheck:e2e`, Contracts, Worker Runtime, Web (Vitest) and API unit tests | none |
| `api-integration` — API integration tests | `npm run test:integration -w @forgeops/api` | Testcontainers `postgres:16-alpine` via the runner's Docker; ephemeral Temporal dev server started by the tests from the pinned Temporal CLI (`TEMPORAL_CLI_PATH`) |
| `full-stack` — smoke + browser E2E (after both jobs above pass) | `scripts/e2e-smoke.mjs`, then `npm run e2e -w @forgeops/web` (Playwright Chromium) | job-local PostgreSQL service container, in-memory Temporal dev server (loopback, `--headless`), API, Control Plane Worker, Worker Runtime and Vite dev server started inside the job |

The `lint` job runs in parallel with the test jobs, so a lint failure and a test failure are both
reported in the same run; either fails the workflow. In the `unit` job every suite runs even if an earlier suite failed, so one run reports all failures; any
failed step fails the job. Skipped steps are shown as skipped, never as passed.

## Lint

ESLint 10 with one flat config for the whole monorepo: [`eslint.config.mjs`](../eslint.config.mjs).

Run locally:

| Scope | Command |
|---|---|
| Everything (what CI runs) | `npm run lint` |
| One workspace | `npm run lint -w @forgeops/api` (or `@forgeops/web`, `@forgeops/worker-runtime`, `@forgeops/contracts`) |
| Root scripts and the config itself | `npm run lint:root` |

Each workspace runs `eslint . --max-warnings 0` from its own directory; ESLint finds the root config.

What is checked:

- **Rules:** ESLint `recommended` + typescript-eslint `recommended` everywhere; `react-hooks/rules-of-hooks`
  and `react-hooks/exhaustive-deps` (both errors) in `apps/web/src`. `no-unused-vars` allows `_`-prefixed
  names (intentionally unused bindings). Unused `eslint-disable` comments are errors. No formatting
  rules (the repository has no Prettier).
- **Environments (globals):** Node for `apps/api`, `apps/worker-runtime`, root `scripts/`, the Playwright
  suite (`apps/web/e2e`) and tool configs; browser for `apps/web/src`; browser + Node for web unit tests
  (Vitest jsdom); neither for `packages/contracts/src`, which runs in both.
- **Not type-aware.** `tsc` already typechecks every workspace in the `unit` job; type-aware rules would
  need a parser project per tsconfig (including the API's decorator settings) and make lint several times
  slower. Revisit if a specific type-aware rule (for example `no-floating-promises`) is wanted.
- **Ignored:** `node_modules/`, `dist/`, `dist-check/`, `coverage/`, generated drizzle migrations and
  snapshots, Playwright output and session state, and `smoke-tests/` (standalone, not a workspace).

How it fails: any ESLint error or warning fails (`--max-warnings 0`); a workspace without a `lint` script
fails the root command (`npm run lint --workspaces` without `--if-present`); a lint target with no
lintable files makes ESLint exit with an error. If a workspace fails, npm still lints the remaining
workspaces and reports every failure, but `lint:root` is then not run in that invocation.

No rule is disabled globally. The only inline exceptions are eight pre-existing
`eslint-disable-next-line react-hooks/exhaustive-deps` comments in `apps/web/src` (dialogs and
`lib/hooks.ts`), each on an effect that deliberately runs only when a dialog opens or when a value-compared
literal changes, each with a one-line reason above it. They are still needed: an unused disable comment
is itself an error.

## Workflow security

- Trigger is `pull_request`, never `pull_request_target`: fork pull requests run with a read-only
  `GITHUB_TOKEN` and no secrets. Workflow `permissions` are `contents: read` only.
- `actions/checkout` runs with `persist-credentials: false`, so the token is not left in `.git/config`
  for dependency install scripts or tests to read.
- No untrusted event data (PR titles, bodies, branch names) is interpolated into `run:` scripts.
- All actions are official `actions/*` actions pinned to full commit SHAs (tag in a comment). Update
  them deliberately; Dependabot for `github-actions` is not configured.
- Steps run with `bash -eo pipefail`. Pull request runs are cancelled when superseded; runs on `main`
  are never cancelled.
- The Playwright suite runs with `--forbid-only`; Vitest refuses `.only` when `CI=true`.

## Isolation and secrets

- All databases are created inside the job and destroyed with it. The `full-stack` database password
  (`forgeops-ci-only`) is a throwaway value for a container that exists only for that job.
- The bootstrap Owner and E2E member passwords are random per run (`openssl rand`) and masked with
  `::add-mask::`. Dispatch keys are generated per run with `npm run keys:generate` into the git-ignored
  `.secrets/` directory.
- `apps/api/.env` is written inside the job only (it is git-ignored).
- `LOGIN_RATE_LIMIT_PER_MINUTE=30` on the throwaway `full-stack` stack only: the smoke test and the
  browser suite log in several users from one IP within a minute. The rate limits are still covered by
  the API integration tests (`test/identity/hardening.int.test.ts`).
- Stack logs and Playwright `test-results/` are uploaded only when the `full-stack` job fails (7-day
  retention). API logs redact cookies, CSRF tokens and passwords. Session state (`apps/web/e2e/.auth/`)
  is never uploaded.
- The Temporal UI is disabled in CI (`--headless`, ADR-017).

## Caching

- npm download cache keyed on `package-lock.json` (`actions/setup-node`).
- Temporal CLI 1.10.1 release archive (downloaded from the official `temporalio/cli` release). Its
  SHA-256 is verified by `scripts/ci/install-temporal-cli.sh` on every run, cache hit or not, and the
  binary is extracted fresh each time.
- Playwright Chromium keyed on the installed `@playwright/test` version; system libraries are installed
  on every run.

## Not run in CI

- `smoke-tests/temporal/` — a standalone, manual SDK sanity check with its own lockfile; it is not part
  of the workspaces and is superseded by the API's Temporal integration tests.

## Running the same steps locally

See `docs/LOCAL_DEVELOPMENT.md` §5. The CI helpers can also be used locally:

- `node --env-file=apps/api/.env scripts/ci/wait-for-stack.mjs` waits until a started stack reports
  `healthy`.
