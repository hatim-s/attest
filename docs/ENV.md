# Environment variables

## Lifecycle hooks

Attest gives a [hook](concepts/eval-lifecycle.md) a small environment:

| Variable                                                  | Hooks                                           |
| --------------------------------------------------------- | ----------------------------------------------- |
| `ATTEST_PROJECT_ROOT`, `ATTEST_RUN_ID`                    | every hook                                      |
| `ATTEST_TEST_ID`, `ATTEST_CASE_ID`, `ATTEST_WORKER_INDEX` | case hooks                                      |
| `ATTEST_WORKER_DIRECTORY`                                 | case hooks, when the test sets up workers       |
| `ATTEST_CASE_OUTCOME`                                     | `after_agent`, `after_evaluation`, `after_case` |
| `ATTEST_RUN_STATUS`, `ATTEST_RUN_SUMMARY` as JSON         | `after_run`                                     |

## Vercel Sandbox credentials

A `native_cli` agent with `sandbox.kind` set to `vercel` creates a remote Vercel Sandbox even
when Attest itself runs on a developer machine. It is not a local or offline sandbox.

Use one of these credential routes in the environment of the `attest` process:

- `VERCEL_OIDC_TOKEN`
- `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID` together

The three variables in the second route form one credential set. Attest rejects an incomplete set.
Do not put credential values in `attest/agents/*.json`, `--sandbox-json`, argv, or checked-in shell
scripts.

## CLI and model providers

`CI=true` disables prompts. Other values do not. Prompts also require human output,
input/output TTYs, no `--from-json`, and no `--non-interactive`.

The TanStack judge adapters use `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` for their
respective providers when no explicit SDK key is supplied. Agent processes do not
inherit provider secrets automatically. Explicit `from_env` mappings resolve named
host variables for configured secret fields; process environment allowlists opt in
host values. Never put the secret value in an authored resource.

Set `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` to route a judge or generated story turn
to a compatible provider gateway. The OpenAI adapter uses the Responses API, so the
gateway must serve `/responses` under the configured base URL. Include `/v1` in the
OpenAI base URL when the gateway uses that prefix. The Anthropic adapter uses the
Messages API and adds `/v1/messages`.

## Native process environment

Native CLI invocations receive `ATTEST_PROTOCOL`, `ATTEST_RUN_ID`, and `ATTEST_CASE_ID`.
These identifiers override allowlisted host values. By default `HOME` and `TMPDIR`
point inside the attempt directory, `LC_ALL` is `C`, and `PATH` contains only absolute
host entries. Explicit allowlisting can replace these environment defaults.

## Attest home directory

`ATTEST_HOME` overrides the `~/.attest` directory. When it is set, Attest reads the project
registry from `<ATTEST_HOME>/projects.json` and the cloud credentials from
`<ATTEST_HOME>/cloud/credentials.json`. When it is unset, both live under `~/.attest`.
Attest resolves symbolic links in `ATTEST_HOME` once at startup, so a path under a linked
directory such as macOS `/var` works, and the directory may not exist yet. `~/.attest` is not
resolved: if it or a parent is a symbolic link, Attest refuses to read or write files there.
See [file layout](reference/file-layout.md#project-registry).

## Cloud credentials

Cloud login takes its URL explicitly and saves credentials in
`~/.attest/cloud/credentials.json`, or under `ATTEST_HOME` when it is set.
Set `ATTEST_CLOUD_URL` and `ATTEST_CLOUD_TOKEN` together for CI. The pair overrides
saved session credentials. The URL must be an HTTPS origin, or HTTP on loopback.
An incomplete or malformed pair fails without falling back to the credentials file.
The project token identifies its project through the server. If a local cloud link
exists, its origin and project ID must agree. See [cloud commands](cli/cloud.md).

## Developer controls

The CI lint step sets `NODE_OPTIONS=--max-old-space-size=4096` so Node has enough
heap for ESLint's TypeScript programs. The setting applies only to that step.

`FUZZ=1` enables conformance fuzz tests. `FUZZ_ITERATIONS` overrides their iteration
count. The `test:fuzz` script enables `FUZZ` itself. Telemetry opt-outs described in
[the telemetry policy](TELEMETRY.md) are requirements for a future change, not current switches.

## Turborepo remote cache

Set `TURBO_TOKEN` and `TURBO_TEAM` in your shell to enable Vercel Remote Cache.
CI reads the repository secret `TURBO_TOKEN` and repository variable `TURBO_TEAM`.
Without them Turbo uses its shared local cache. No account linking is required by
these scripts. Configure credentials in GitHub settings; never commit their values.

Build hashes include `NODE_ENV` and `VITE_*`. Test hashes include `CI`, `FUZZ`,
`FUZZ_ITERATIONS`, `VITEST_MAX_THREADS`, `VITEST_MAX_FORKS`, and the Attest
home, cloud and test-secret overrides listed in `turbo.json`. Runtime-only provider
credentials are not needed by the offline test suite.

## Named localhost address

`PORTLESS_URL=http://attest.localhost` makes `attest web` open the Portless address when listening on port 4412.
