# Native agent integrations

Use the native `attest.agent-invocation` envelope when you control the agent process or HTTP endpoint. Attest sends one JSON request and expects one JSON response, with no mapping config.

## Run a command that already has a text or JSON interface

Use `--stdout text` to take the command's trimmed stdout as its answer. This example
passes the case input as one argument to a Python script in the project.

```sh
cat > support_bot.py <<'PY'
import sys

print(f"support: {sys.argv[1]}")
PY
attest agent add bot --stdout text --argv-json '["python3","support_bot.py","{{input}}"]'
attest agent test bot --input '"Where is my order?"'
```

Use `--stdout json` if the command prints JSON. Attest reads the whole document or
a trailing JSON object or array. If log lines follow the reply, the last complete
object or array on a line starting at column zero wins. Set `--response-pointer` to select the answer
from that document. Optional `--error-pointer` and `--trace-pointer` select an
error or an Attest trace.

Use `{{input}}` for the case input or `{{input/question}}` to select a field by
JSON Pointer. Each argv entry stays a single argument. Strings pass through as
written and other values are serialized as JSON. If neither argv nor
`--stdin` maps the input, Attest sends it to stdin. Use `--stdin` for a plain
text template or a JSON object with input placeholders in its values.

These commands use the same working directories, environment references, and
Vercel sandbox options as native CLI agents. For a story, each process receives
the current turn's input. Include any required context in the turn input.

## Copy-paste example

```sh
mkdir attest-native-guide && cd attest-native-guide
cat > agent.mjs <<'EOF'
// A foreground native agent receives one request document and writes one response document.
let source = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) source += chunk;
const request = JSON.parse(source);
process.stderr.write(`handling ${request.case_id}\n`);
process.stdout.write(JSON.stringify({
  protocol: 'attest.agent-invocation',
  output: { echoed: request.input }
}));
EOF

attest project init . --name native-guide --non-interactive --output json
attest agent add local-echo \
  --argv-json '["node","./agent.mjs"]' \
  --timeout 30s \
  --output json
attest agent test local-echo --input '{"question":"hello"}' --output json
```

## Prerequisites

- `attest` on `PATH` and Node.js 22 or newer for this example.
- An empty working directory. `project init` refuses conflicting generated paths.
- The command must be executable without a shell. Prefer `--argv-json` when an argument contains spaces or punctuation.

## Expected files

```text
attest-native-guide/
├── agent.mjs
├── attest.project.json
└── attest/agents/local-echo.json
```

`agent test` is a connection probe and does not create `.attest/runs.db` unless `--record` is passed.

## Expected stdout

Each command using `--output json` writes one `attest.cli-result` document. The final document has `ok: true`, `command: "agent.test"`, and a `result.response.output` equivalent to:

```json
{ "echoed": { "question": "hello" } }
```

The example log is written to stderr, so it never corrupts the response envelope.

## Cleanup

```sh
cd ..
rm -rf ./attest-native-guide
```

## Run a native agent in Vercel Sandbox

Vercel Sandbox is an opt-in remote execution mode for `native_cli`. Attest can run locally while
each case runs in a Vercel-managed sandbox. This mode needs network access and Vercel
credentials, so it does not provide a local or offline sandbox.

Pass the complete sandbox definition when you author the agent:

```sh
attest agent add remote-echo \
  --argv-json '["node","./agent.mjs"]' \
  --sandbox-json '{"kind":"vercel","files":[{"source":"agent.mjs","destination":"agent.mjs"}],"artifacts":[{"source":"result.json","destination":"result.json"}],"artifact_directory":".attest/artifacts"}' \
  --timeout 30s \
  --output json
```

The stored `sandbox` object has this shape:

```json
{
  "kind": "vercel",
  "image": "vercel/sandbox/universal",
  "files": [{ "source": "agent.mjs", "destination": "agent.mjs", "mode": 493 }],
  "artifacts": [{ "source": "result.json", "destination": "result.json" }],
  "artifact_directory": ".attest/artifacts"
}
```

`image`, `artifacts`, and `artifact_directory` are optional. Omitting `image` selects
`vercel/sandbox/universal`. `artifact_directory` is required when artifacts are configured and the
eval does not have worker directories. `agent test` always requires it when artifacts are configured
and fails with `project_invalid` otherwise. A probe writes artifacts under
`<artifact_directory>/<run-id>/connection-test`.

Attest transfers only the regular files named in `files`. Each `source` is a fixed project-relative
file and each `destination` is its sandbox path. Attest does not expand globs, upload directories,
follow symbolic links, or infer files from argv. List the executable and every runtime dependency
that the command needs. `mode` is the optional numeric file mode, such as decimal `493` for octal
`0755`.

The sandbox workspace is `/vercel/sandbox/workspace`. A transport `cwd` resolves relative to that
directory. Relative argv entries also remain relative inside the sandbox. Attest does not rewrite
them to an absolute path from the host project.

Artifact transfer is similarly explicit. After the command finishes, Attest downloads each regular
file named by `artifacts[].source`. It does not download directories, globs, symbolic links, or
unlisted sandbox files. When the eval has a worker directory, Attest writes each artifact to:

```text
<worker_directory>/<mapping.destination>
```

Without a worker directory, Attest writes it to a per-case directory under the configured root:

```text
<project>/<artifact_directory>/<run_id>/<configured_index>/<mapping.destination>
```

The agent's existing `limits.response_bytes` bounds each uploaded file, each downloaded artifact,
and both aggregate transfer totals in this first version. The same limit still bounds stdout.

Each case gets a fresh sandbox. Attest uploads the configured files once, reuses that sandbox for
the case's configured retries, and downloads artifacts after the terminal attempt. It stops the
sandbox before the eval runs `after_case`. Changes made by an earlier retry remain visible to later
retries for the same case.

Set either `VERCEL_OIDC_TOKEN` or the complete `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and
`VERCEL_PROJECT_ID` set in the environment that launches Attest. See [Environment
variables](https://github.com/hatim-s/attest/blob/main/docs/ENV.md). Never put their values in the agent resource.

## Request and response contract

For a foreground CLI agent, Attest writes exactly one request document to stdin. Required request fields are `protocol`, `run_id`, `case_id`, and `input`; story runs also include `story` with the current turn id and index and the previous inputs and outputs.

Write exactly one response document to stdout:

```json
{
  "protocol": "attest.agent-invocation",
  "output": "the final answer"
}
```

Use `error` instead of `output` when the agent handled the request but could not answer:

```json
{
  "protocol": "attest.agent-invocation",
  "error": { "code": "tool_unavailable", "message": "Search is unavailable." }
}
```

Exactly one of `output` and `error` is required. An `error` envelope is an agent result; malformed JSON, a non-zero exit, timeout, or missing envelope is an invocation failure.

## Native CLI working directory

Native and mapped CLI agents start in the project root by default. This is the folder that
contains `.attest`, even when you run Attest from a subfolder. Use `--cwd support` to start in
the project's `support` directory. An eval worker directory takes precedence.

Attest resolves arguments starting with `./` or `../` against the project root. With the
default working directory or `--fresh-cwd`, it also resolves existing project files with an
extension or a slash in their name, such as `bot.py` and `src/bot`. With an explicit `--cwd`,
Attest passes other relative arguments as written. The default `HOME` and `TMPDIR` are in a
temporary directory for each attempt.

Use `--fresh-cwd` for agents that write files, especially when cases run at the same time.
Each attempt gets its own empty folder, which Attest removes afterwards. This also helps
keep coding agents from finding expected answers under `.attest` from their starting folder.
Use a sandbox if the agent needs filesystem isolation. A sandbox already supplies its own
workspace, so it cannot be combined with `--fresh-cwd`.

## Native HTTP

An endpoint that already speaks the same envelope needs no response mapping:

```sh
attest agent add native-api \
  --native-http https://agent.example.com/invoke \
  --header-env Authorization=AGENT_API_TOKEN \
  --timeout 30s \
  --output json
```

Attest sends `POST` with the native request envelope as JSON and requires a native response envelope. `--header-env Authorization=AGENT_API_TOKEN` stores `{ "from_env": "AGENT_API_TOKEN" }`, not the environment value. Set the variable only in the process that runs `agent test` or `eval run`.

## Security and redaction

- Foreground commands are argv arrays, not shell programs. Attest does not expand pipes, redirects, command substitutions, or environment variables in argv.
- `cwd` must be project-relative and resolve inside the project. The child receives a minimal environment plus only values explicitly referenced with repeatable `--env NAME=VARIABLE_NAME` or set with `--env-literal NAME=VALUE`.
- Never pass credentials as argv literals. They can appear in process listings and command diagnostics. Use `--env` or `--header-env` references.
- stdout and HTTP bodies are bounded. Unknown response fields are warnings. Attest bounds raw evidence and stderr excerpts and redacts secret values before probe output or persistence.
- Native HTTP endpoints follow the [network rules](./curl-and-http.md#security-and-redaction).
- A `native_cli` process runs as trusted local code unless its resource opts into Vercel Sandbox.
  Attest supervises and terminates local processes. Vercel-sandboxed processes run remotely in a
  fresh sandbox for each case.

## Testing and cancellation

Probe the exact resource before attaching it to a test:

```sh
attest agent test local-echo --input-file ./probe-input.json --output json
```

`--input` accepts one JSON value, so strings need JSON quoting, for example `--input '"hello"'`. Ctrl-C or SIGTERM cancels the probe and terminates a foreground process tree.

## Stable errors

See [Agent transport failures](../reference/errors.md#agent-transport-failures) for the
`details.invocation_code` values.

## Connect a Promise handler

Install `@attest/client` in the agent's Node project. A command owns stdout for its reply, so
`runAgent` sends handler logs and other stdout writes to stderr. It exits the process once the reply
is flushed, even if a timer or connection pool is still open. Finish any required writes and
await any required cleanup before returning from the handler.

`agent.mjs`

```js
import { runAgent } from '@attest/client/node';

await runAgent(async (input) => {
  console.log('Received a case');
  return { output: input };
});
```

```sh
attest agent add echo --argv-json '["node","agent.mjs"]'
attest agent test echo --input '"hello"'
```

For an HTTP agent, `serveAgent` resolves with its URL and an async `close()` method. The server
defaults to loopback on an available port. A thrown handler error becomes an agent error response.

`server.mjs`

```js
import { serveAgent } from '@attest/client/node';

const server = await serveAgent({
  handler: async (input) => ({ output: input }),
});
console.log(server.url);
```

Run `node server.mjs`. Pass the printed URL to `attest agent add echo-http --native-http <url>`.
