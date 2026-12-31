# Contributing

## Set up the workspace

Use Node.js 22.15 or newer and Bun 1.4. From the repository root:

```bash
bun install --frozen-lockfile
bun run build
node packages/cli/dist/cli.js --help
```

Build before running the CLI or package tests. Workspace imports resolve to compiled
`dist/` exports, so rebuild after editing a dependency package. The build also embeds
the dashboard in the CLI; a TypeScript-only build of `packages/cli` does not rebuild
that dashboard.

### Use your build outside the checkout

From the repository root, define `tasdiq` as a shell function:

```bash
TASDIQ_CLI="$PWD/packages/cli/dist/cli.js"
tasdiq() { node "$TASDIQ_CLI" "$@"; }
tasdiq --version
```

It works from any folder, and in this terminal it replaces a `tasdiq` installed from npm. A new shell does
not have it. There, define both lines again with the full path in `TASDIQ_CLI`, or run
`node /path/to/checkout/packages/cli/dist/cli.js`. Then follow the [quickstart](docs/quickstart.md).

## Find the owning package

The [architecture guide](docs/ARCHITECTURE.md) explains the dependency rules and where new code belongs. Cloud code can reuse contracts, core, executor, and runtime without importing the CLI or local application.

Put focused tests and fixtures together in the owning module's existing `_tests_/` directory. Read [AGENTS.md](AGENTS.md) for repository
instructions and [docs/TESTING.md](docs/TESTING.md) for the testing policy.

## Verify a change

During development, run the owning package's tests, for example:

```bash
bun run --cwd packages/contracts test
```

Before submitting, run the repository checks:

```bash
bun run typecheck
bun run lint
bun run format:check
bun run test
bun run build
```

If you change contract schemas, run `bun run generate:schemas` and include the generated
artifacts. Document script changes in [docs/SCRIPTS.md](docs/SCRIPTS.md). Keep examples
and structured help consistent with CLI changes. Required tests use local fixtures and
do not need provider credentials. CI checks Linux and macOS.

For package contents and installation checks, use the
[release guide](docs/RELEASING.md). A passing workspace build alone does not verify
that the published packages install outside the repository.

## Submit changes

Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages, such as
`feat(core): add a run reader` or `fix(cli): report malformed input`.

All contributions require a Developer Certificate of Origin (DCO) sign-off. Add one with
`git commit -s`; this certifies that you have the right to submit the contribution under the
project license.
