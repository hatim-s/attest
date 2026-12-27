# Five-minute native-agent quickstart

## Copy-paste example

Create an isolated directory, then set up the CLI using the [README](../README.md).

```bash
ATTEST_EXAMPLE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/attest-quickstart.XXXXXX")"
cd "$ATTEST_EXAMPLE_DIR"
```

If you installed the CLI with npm, run these commands in the installation directory and use
`npx attest` in place of `attest` below. The source setup defines `attest` as a shell function.

```bash
cat > agent.mjs <<'EOF'
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
// Echo the normalized request input through the native agent response protocol.
process.stdout.write(JSON.stringify({ protocol: 'attest.agent-invocation', output: request.input }));
EOF
printf '%s\n' '{"id":"refund-basic","input":"refund policy","expected":"refund policy"}' > cases.jsonl

attest project init . --name support --non-interactive --output json
attest agent add support --argv-json '["node","./agent.mjs"]' --timeout 5s --output json
attest agent test support --input '"ping"' --output json
attest test add smoke --agent support --cases ./cases.jsonl --check output-equals --output json
attest eval run smoke --output json
```

The agent starts in the project root, even if you run `attest agent test` from a subfolder.
Add it with `--fresh-cwd` if it needs a new empty folder for each attempt.

## Prerequisites

- Node.js 22.15 through 22.x or Node.js 23.4 or newer.
- The built or installed CLI from the [setup instructions](../README.md).
- An empty writable directory. Do not run the example inside an existing Attest project.
- No credentials or network access are required for the evaluation.

## Expected files

After initialization and authoring, the directory contains `attest.project.json`,
`attest/agents/support.json`, `attest/metrics/output-equals.json`, and
`attest/tests/smoke.json`. `agent.mjs` and `cases.jsonl` are the two input fixtures.

`.attest/runs.db` does not exist until `attest eval run smoke --output json` creates it.

## Expected stdout

Each command prints one [`attest.cli-result`](./reference/schemas.md#attestcli-result) and nothing
else on stdout. In order, the `command` values are `project.init`, `agent.add`, `agent.test`,
`test.add`, and `eval.run`. Every command that changes the project returns the next one to run in
`result.next_command`, and prints it as `Next:` in human output.

The full envelope is defined in [schema reference](./reference/schemas.md). If a command
fails, inspect `error.code` and use the [error catalog](./reference/errors.md); do not
parse `error.message` as an API.

The evaluation should exit `0`, with `result.verdict: "pass"` and a
`result.run_id`. A completed evaluation with a failing score exits `1` even though
the envelope has `ok: true`.

## Cleanup

Leave the directory, then remove the example directory you created. Cleanup removes the
authored resources and local run database; Attest does not create remote state in this
journey.

## What the commands created

`attest.project.json` is the `attest.project` manifest. It indexes canonical resource
files and their content hashes. The `support` agent uses the native
`attest.agent-invocation` stdin/stdout protocol. `test add` writes the `smoke` test, its
`refund-basic` case from the JSONL file and the `output-equals` metric in one step. The metric
compares the output with each case's expected value, and other tests can share it.

The final command resolves those authored resources into an immutable evaluation
snapshot and persists its results. Read the [resource model](./concepts/resource-model.md)
and [evaluation lifecycle](./concepts/eval-lifecycle.md) for those boundaries.

## Next steps

- See the cases of the run with `attest show run latest --cases all`, and one case in full with
  `attest show case <case-id>`.
- Open the local dashboard with `attest web --no-open`, then open its printed URL
  in your browser. Stop the server with Ctrl+C.
- Read [the security page](../SECURITY.md) before you run a project someone else wrote.
- [Connect other agent transports](./cli/agents.md).
- [Import CSV, JSON, or JSONL tests and datasets](./cli/tests-and-datasets.md).
- [Create assertion, judge, and executable metrics](./cli/metrics.md).
- [Select, stream, cancel, diff, and report runs](./cli/eval-runs.md).
- [Discover installed CLI contracts](./cli/index.md#discover-commands-without-prose).
