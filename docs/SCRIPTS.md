# Package scripts

Run workspace commands from the repository root. To run one package script, use
`bun run --cwd packages/<package> <script>`.

| Script             | Root behavior                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `build`            | Builds packages in dependency order through Turborepo.                                                                      |
| `typecheck`        | Builds dependencies, checks package source, and checks release scripts.                                                     |
| `lint`             | Checks TypeScript, TSX, and package import boundaries with ESLint.                                                          |
| `lint:fix`         | Applies available ESLint fixes.                                                                                             |
| `test:lint-rules`  | Runs local lint rule suites, typed schema decoder ownership, Effect import/execution ownership checks, also required in CI. |
| `test:scripts`     | Checks where `release:publish` sends packages, with npm and registries on loopback. Also required in CI.                    |
| `test`             | Runs package tests serially to isolate process fixtures.                                                                    |
| `test:acceptance`  | Builds every package, then runs the CLI packed-install journeys.                                                            |
| `test:portability` | Runs the compiled executor and runtime checks on Node and Bun, and the local SQLite tests on Bun. Build first.              |
| `generate:schemas` | Regenerates JSON schemas from contracts.                                                                                    |
| `format:check`     | Checks repository formatting with Prettier.                                                                                 |
| `format`           | Formats repository files with Prettier.                                                                                     |
| `bench:eval`       | Times `tasdiq eval run` end to end on a generated project. Build first. See [Eval benchmark](#eval-benchmark).              |

## Application packages

| Script            | Packages                                                    | Behavior                                                                                                                                                          |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`           | contracts, core, api, executor, client, runtime, local, cli | Compiles production artifacts into `dist`, excluding tests. Core, api, executor, client, runtime, and local use `tsc --build` to build referenced packages first. |
| `typecheck`       | contracts, core, api, executor, client, runtime, local, cli | Checks source and test types without emitting files.                                                                                                              |
| `test`            | contracts                                                   | Runs protocol and schema tests.                                                                                                                                   |
| `test`            | core                                                        | Runs domain comparison, import, trace, and record tests.                                                                                                          |
| `test`            | api                                                         | Runs API contract, server, client, and dashboard bootstrap tests.                                                                                                 |
| `test`            | executor                                                    | Runs invocation, transport, and process-cleanup tests with one worker.                                                                                            |
| `test`            | client                                                      | Runs the callback runner, artifact collection, and mock Pi handler tests with one worker.                                                                         |
| `test:node`       | executor                                                    | Runs compiled executor acceptance checks on Node. Build executor first.                                                                                           |
| `test:bun`        | executor                                                    | Runs the same compiled executor checks on Bun. Build executor first.                                                                                              |
| `test`            | runtime                                                     | Runs scheduling, lifecycle hooks, metric, and cancellation tests with one worker. Executor owns isolation providers.                                              |
| `test`            | local                                                       | Runs project, transaction, SQLite, application, and local server tests with one worker.                                                                           |
| `test:bun`        | local                                                       | Runs the SQLite handle tests on Bun. The normal `test` skips them on Node.                                                                                        |
| `test`            | cli                                                         | Runs terminal command tests with one worker, excluding `src/acceptance/**`.                                                                                       |
| `test:acceptance` | cli                                                         | Runs packed-install journeys separately from package `test`.                                                                                                      |

## Supporting packages

| Script      | Package     | Behavior                                                                  |
| ----------- | ----------- | ------------------------------------------------------------------------- |
| `generate`  | schemas     | Writes public JSON schemas from the contract registry.                    |
| `typecheck` | schemas     | Checks generation and artifact validation code.                           |
| `test`      | schemas     | Checks the generated schema file set and exact content against contracts. |
| `build`     | web         | Builds the self-contained dashboard HTML module for local embedding.      |
| `typecheck` | web         | Checks dashboard source and tests.                                        |
| `test`      | web         | Runs focused dashboard tests.                                             |
| `dev`       | site        | Serves the marketing page at `http://127.0.0.1:8735`.                     |
| `build`     | site        | Bundles the page, scene and model into `dist/index.html`.                 |
| `preview`   | site        | Serves the built marketing page on the same loopback address.             |
| `typecheck` | site        | Checks the site build and preview server.                                 |
| `test`      | conformance | Runs public protocol fixtures.                                            |
| `test:fuzz` | conformance | Runs parser fuzzing with `FUZZ=1`.                                        |
| `typecheck` | conformance | Checks conformance source.                                                |

Conformance commands run with `bun run --cwd conformance <script>`.

Runtime also provides `test:node` and `test:bun`. They run the same compiled eval pipeline on each host, including isolated case files, all case stages, and persistence. `test:node` also checks that importing the runtime loads no judge provider SDK. Build runtime first. The root `test:portability` script runs both packages' `test:node` and `test:bun`, then local's `test:bun`.

## Release scripts

| Script              | Package              | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release:pack`      | root                 | Deletes old build output, builds every package and the schemas without the Turbo cache, and packs ten archives into `dist/release/`, with their checksums and source commit. Accepts versions x.y.z and x.y.z-alpha.n. Turbo shares its cache between worktrees, and a cached build can hold files whose source is gone.                                                                                                                                         |
| `release:check`     | root                 | Packs and installs the CLI alone with npm and pnpm, checks a second npm install beside Effect 3, and verifies evaluation, reports, lifecycle scripts, public types, CommonJS, SQLite, schemas, and the dashboard.                                                                                                                                                                                                                                                |
| `release:publish`   | root                 | Publishes the archives in `dist/release/` in dependency order. Takes `--user <npm user>`, and is a dry run without `--confirm`. Refuses a dirty worktree, archives from another commit or with other checksums, another npm login, and npm settings that name another registry. `--registry` accepts a registry on loopback, to rehearse with. Skips a version that npm already has with the same contents. Tags x.y.z as `latest` and x.y.z-alpha.n as `alpha`. |
| `release:verify`    | root                 | Runs the install checks of `release:check` against the npm registry. Run it after `release:publish`.                                                                                                                                                                                                                                                                                                                                                             |
| `typecheck:scripts` | root                 | Checks release packaging, consumer verification, and web build/config inputs with Node types.                                                                                                                                                                                                                                                                                                                                                                    |
| `test:fuzz`         | root                 | Builds contracts and runs uncached conformance parser fuzzing.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `prepublishOnly`    | ten release packages | Rejects workspace publication. Publish the reviewed archives instead.                                                                                                                                                                                                                                                                                                                                                                                            |

## Eval benchmark

`bun run bench:eval --cases 200 --runs 3 [--concurrency <n>]` generates a throwaway project in
a temp dir, then runs `node packages/cli/dist/cli.js eval run` against it. The project has one
native CLI agent (`/bin/echo` printing a fixed `tasdiq.agent-invocation` response) and three
assertion metrics, so the run needs no network and no LLM. Each timed run starts with an empty
`.tasdiq/` directory. The script also times `--help` and a one-case eval as the startup floor.

Stdout is one JSON object with min, median and raw samples for each measure, plus ms per case.
Stderr has a short table. `concurrency` in the report is the value the CLI resolved, read from the
`run_started` event, and `concurrency_source` is `default` or `flag`. The CLI default is 4
(`DEFAULT_EVAL_CONCURRENCY` in `packages/core/src/eval/eval-resolver.ts`). Timed runs pass
`--timeout 30m` to bound the benchmark. Project setup is not timed.

Every CLI call runs with `TASDIQ_HOME` set inside the temp dir, so the benchmark never writes to
your project registry. The script deletes its temp dir when it finishes, fails, or receives
SIGINT or SIGTERM (exit 130 or 143).

## Compiler and cache ownership

Every `typecheck` script, the eight package `build` scripts and `typecheck:scripts`
run `effect-tsgo tsc@7.0.2`. Effect language service errors and warnings fail
these scripts; [EFFECT.md](EFFECT.md#language-service) describes the setup. The web
build bundles with Bun and the site build bundles with esbuild, so neither runs tsc.
`effect-tsgo` runs the TypeScript 7.0.2 build from its platform package and
ignores any `tsc` binary on PATH. `typescript7`, an exact npm alias for
`typescript@7.0.2`, stays installed for editors. The ordinary `typescript@5.9.3`
package supplies ESLint's type-aware JavaScript API.

`lint` uses ESLint's content cache at `node_modules/.cache/eslint/`; its type-aware
rules and project configuration are unchanged. `generate:schemas` runs Turbo's
schema `generate` task, which caches `generated/**` after building contracts.
Builds cache `dist/**` and package-root `*.tsbuildinfo`; typechecks cache their
package-root `*.tsbuildinfo`. Site typechecking emits nothing. The checked build
artifacts and build-info files contain no absolute worktree paths. Default task
inputs include package source and configuration; global inputs also include the
shared tsconfig, root manifest and lockfile. No custom local cache directory is used.
