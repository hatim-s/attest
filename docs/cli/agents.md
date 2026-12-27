# Agents


## What do you have?

| What you have | Command |
| --- | --- |
| A script that prints text | `attest agent add bot --stdout text --argv-json '["python3","support_bot.py","{{input}}"]'` |
| A script that prints JSON | `attest agent add bot --stdout json --argv-json '["node","bot.mjs"]' --response-pointer /answer` |
| A native Node handler using [runAgent](../integrations/native.md#connect-a-promise-handler) | `attest agent add bot --argv-json '["node","agent.mjs"]'` |
| A streaming chat API | `attest agent add chat --stream-url "$CHAT_URL" --stream-format openai-chat --header-env Authorization=CHAT_AUTHORIZATION --body '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"{{input}}"}]}'` |
| An HTTP request copied as cURL | `attest agent import request.curl --type curl --as bot --map-body /prompt=/question --response-pointer /answer` |

Run `attest agent test` with the agent id and a sample input. Text and JSON commands
accept `{{input}}` for the whole input or `{{input/question}}` for one field. See
[chat stream formats](../integrations/polling-and-streams.md#chat-stream-formats) for the chat environment variables.

The last two commands write the same input field in two ways. `agent add` takes `{{input/question}}`
inside a command or a body. `agent import --map-body` takes a JSON pointer after the `=`: `/question=/name`
fills the body field `question` from the input field `name`, and `/question=` fills it with the
whole input, which is what a case with a text input needs.

## Copy-paste example

Create a native agent, prove its envelope, and keep the probe out of the run store:

```sh
cat > agent.mjs <<'EOF'
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
process.stdout.write(JSON.stringify({
  protocol: 'attest.agent-invocation',
  output: request.input,
}));
EOF

attest project init . --name support --non-interactive --output json
attest agent add support --argv-json '["node","./agent.mjs"]' --timeout 5s --output json
attest agent test support --input '"ping"' --output json
```

## Prerequisites

- Attest is installed and `attest help agent add --output json` succeeds.
- Node.js 22 or newer is available for the example agent.
- Run the commands from an empty directory. An existing project may omit `project init`.

## Expected files

`project init` writes the manifest. `agent add` writes the agent file and updates its hash in the
manifest. `agent test` writes nothing unless `--record` is present. See
[File layout](../reference/file-layout.md) for the paths.

## Expected stdout

Each command prints one [`attest.cli-result`](../reference/schemas.md#attestcli-result). For the
probe, `command` is `agent.test` and `result` holds the normalized agent response.

## Cleanup

```sh
rm -f agent.mjs attest/agents/support.json attest.project.json
rmdir attest/agents attest 2>/dev/null || true
```

## Interactive authoring

When [prompts are enabled](./index.md#prompts-and-non-interactive-runs), `attest agent add` asks for
an id and one transport: `cli` (the default), `text`, `json`, `http`, `background`, `jsonl`, `stream`, or
`websocket`. Transport questions have defaults where the contract defines them. The CLI then shows
the semantic operations and a redacted definition preview. `Apply these changes? [y/N]` defaults
to no.

## Non-interactive and JSON flows

For scripts, prefer `--argv-json` over `--native-command`, which splits a command string into argv.

```sh
PROJECT_HASH=$(attest project show --output json | jq -r '.project_hash_after')
attest agent add support-renamed \
  --argv-json '["node","./agent.mjs"]' \
  --timeout 5s \
  --if-project-hash "$PROJECT_HASH" \
  --output json
```

Both authoring commands accept a complete `attest.command-request` through `--from-json`:

```sh
attest agent add --from-json ./agent-add.json --output json
attest agent import --from-json ./agent-import.json --output json
```

## Transport entry points

Only one transport selector may be supplied to `agent add`:

| Transport | Entry point | Essential contract |
| --- | --- | --- |
| Native process | `--argv-json` or `--native-command` | One process per case; stdin request and stdout response use `attest.agent-invocation`. |
| Mapped process | `--stdout text` or `--stdout json` with `--argv-json` | A foreground command that prints text or JSON. |
| Native HTTP | `--native-http` | External POST endpoint using the native envelope. |
| Managed process | `--background-command` | Run-scoped process plus exactly one readiness method and `--invoke-url`. |
| JSONL bridge | `--jsonl-command` | Run-scoped, correlated lines; serial or multiplexed; in-band cancellation with process fallback. |
| HTTP stream | `--stream-url` | Named chat SSE preset with `--stream-format` and `--body`, or custom SSE or JSONL extraction. |
| WebSocket | `--websocket-url` | Plain `ws://` or `wss://` text JSON; per-case or per-run lifecycle. |
| Callback | `--callback-trigger-url` | External POST or PUT trigger; callback receiver accepts a later completion. |

If a JSONL bridge emits a line over its byte limit, Attest fails the affected
requests and closes that process. Later cases start a fresh bridge once cleanup
is confirmed. If cleanup is uncertain, later cases report why the bridge
could not restart. A multiplexed bridge can have several requests in flight when
this happens. Attest fails those requests because it cannot safely match the
oversized line to a request or replay work the process may have performed. If the
replacement also overflows before accepting a request, Attest stops restarting
the bridge for that run.

The callback flags also set the fetch templates and the receiver:

```sh
attest agent add async-coder \
  --callback-trigger-url https://agents.example/runs \
  --callback-artifact-url 'https://agents.example/artifacts/{{artifact_id}}' \
  --callback-trace-url 'https://agents.example/traces/{{trace_ref}}' \
  --callback-public-url https://attest.example/callbacks \
  --callback-port 8790 --idempotency-header Idempotency-Key
```

See [callback integrations](../integrations/callbacks.md#author-a-callback-agent-from-flags) for
the trigger method, header and query flags.

To retry eligible invocation failures, set `retry` in the agent JSON.
For example, `"retry": { "retries": 2, "backoff": { "kind": "none" } }`
allows two retries with no delay. `attest show case` displays the recorded
attempt count.

Use `attest help agent add --output json` for the current options, conflicts, implied flags, choices,
examples, and request schema.

### Variables, secrets and settings

`--env NAME=VARIABLE_NAME` gives the agent process a variable `NAME`. Attest saves only
`VARIABLE_NAME` and reads its value when the agent runs. `--header-env Authorization=AGENT_TOKEN`
does the same for an HTTP header. `--env NAME` is short for `--env NAME=NAME`. The part after `=` must be the name of a variable. Attest refuses a
value there, such as `ghp_` and 36 letters, without printing it, so a secret pasted there is not
saved. The same check covers `from_env` in a file you edit by hand.

Attest hides every value it reads through `--env` in stored runs, reports and judge prompts. A
setting such as `DEBUG=1` is not a secret, and hiding every `1` would damage those texts. Pass it with
`--env-literal` instead:

```sh
attest agent add support \
  --native-command 'node ./agent.mjs' \
  --env API_KEY=SUPPORT_API_KEY \
  --env-literal LOG_LEVEL=debug
```

The agent file then holds both forms:

```json
"env": { "API_KEY": { "from_env": "SUPPORT_API_KEY" }, "LOG_LEVEL": "debug" }
```

A literal is saved as plain text and never redacted. Attest refuses one whose name looks like a
credential or whose value looks like a token, and points to `--env`.

Attest also refuses a credential in the command itself, such as `--token VALUE` or `password=VALUE`,
in agents, metrics and hooks. A path like `./credentials/agent.mjs` is fine.

### Vercel Sandbox for native processes

Add `--sandbox-json` to run a `native_cli` command in a remote Vercel Sandbox:

```sh
attest agent add support-remote \
  --argv-json '["node","./agent.mjs"]' \
  --sandbox-json '{"kind":"vercel","files":[{"source":"agent.mjs","destination":"agent.mjs"}]}' \
  --timeout 30s \
  --output json
```

This is remote execution and requires network access. See [environment variables](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#vercel-sandbox-credentials)
for credentials and [native agents](../integrations/native.md) for file mappings,
artifact export, and transfer limits.

## Import JSON or cURL

Canonical JSON may come from a local file, stdin, or a bounded HTTP(S) URL:

```sh
attest agent import ./agent.json --type json --as support --output json
attest agent import - --type json --as support --output json
```

cURL import accepts a local UTF-8 file or stdin. It parses the request as data; it does not invoke a
shell. Map captured inputs and credentials explicitly:

```sh
attest agent import ./request.curl \
  --type curl \
  --as support-http \
  --map-body /prompt=/question \
  --header-env Authorization=AGENT_TOKEN \
  --response-pointer /answer \
  --dry-run
```

Without `--response-pointer` the answer is read from `/answer`. The result says so in `notes`.

The interactive cURL flow discovers header and query credential names without echoing their
values, asks for environment bindings, body mappings, response/error/trace pointers, and either a
direct or polling transport. Polling requires a job-id pointer, exactly one status-URL pointer or
same-origin `{{job_id}}` template, a status pointer, terminal success/failure values, and bounded
intervals. Unsupported cURL flags, embedded URL credentials, redirects and unsafe file bodies fail
before any project write.

Import also refuses a captured value whose name looks like a credential, in headers, query values and
body fields. It compares whole parts of a name, so `monkey` is not a key. There are two groups:

| Names with a part such as | In a header or query value | In a body field |
| --- | --- | --- |
| `authorization`, `cookie`, `credential`, `passwd`, `password`, `secret`, `token`, `api_key` | Pass `--header-env` or `--query-env` | Delete the field and send the credential with `--header-env` |
| `auth`, `jwt`, `pwd`, `sig`, `signature`, or a last part `key` | The same, or keep it with `--allow-literal` | Delete it, fill it from the case input with `--map-body`, or keep it with `--allow-literal` |

A header whose value starts with `Bearer` or `Basic` belongs to the first group, whatever its name. A
field called just `key` is allowed in a JSON body. The error names the exact flag for a header or
query value.

A body field cannot read an environment variable, and `--map-body` does not make a name from the first
group acceptable, because every later run refuses these names in a body too.

`--allow-literal` is repeatable and ignores case:

```sh
attest agent import ./request.curl --type curl --as support-http --allow-literal sort_key --dry-run
```

No list of names is complete. The preview shows every header and query value that stays in the agent
file, and `warnings` lists their names. Check them before you commit the file. Attest cannot tell
whether part of a URL path is a secret.

Useful cURL entry points are:

```sh
attest help agent import --output json
attest agent import ./request.curl --type curl --as support-http --dry-run
attest agent import ./request.curl --type curl --as support-http --yes --output json
```

Review the dry run before the final command. Its preview never contains a value you mapped to an
environment variable or the raw request source.

## Replace a definition

Use `--replace` with `agent add` or `agent import` to replace the full definition under
the same id. Omitted fields reset. Tests keep their references. If the id is new, the command creates it.
Use `replace: true` in a JSON request, or preview the field changes with `--dry-run`.

```sh
attest agent add support --native-command "node ./bot-v2.mjs" --replace --dry-run
```

## Test and record

Probe with an inline JSON value, a file, stdin, or a complete command request:

```sh
attest agent test support --input '{"question":"ping"}' --output json
attest agent test support --input hello
attest agent test support --input-file ./input.json --output json
attest agent test support --input-file - --output json
attest agent test --from-json ./agent-test.json --output json
```

`--input` takes JSON. Text that is not JSON and does not start with `{`, `[` or `"` is read as plain
text, and the result has the warning `value_read_as_text`.

`--watch` is human-only. `--record` stores the probe as a run in `.attest/runs.db`. A probe without
it does not write to the run store. Configured sandbox artifact export can still write files. For rename and remove, see [Rename and remove](./index.md#rename-and-remove).

## Remove an agent

Reassign each dependent test before removal. For tests that use the agent as
their story turn writer, use `--turn-writer-agent` to reassign the writer.

```sh
attest test edit smoke --agent support-v2
attest agent remove support --yes
```

The cascade deletes dependent tests and their direct cases. This includes tests
that use the agent only as a story turn writer. Preview the cascade before confirming. Shared dataset files stay in the project.

```sh
attest agent remove support --cascade --dry-run
attest agent remove support --cascade --yes
```

## Agent-readable contract

See [Repair steps for agents](../reference/errors.md#repair-steps-for-agents).
