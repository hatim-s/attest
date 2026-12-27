# Connect your agent

An agent is anything Tasdiq can send a case input to and get an answer from. You describe how to
reach it once, with `tasdiq agent add` or `tasdiq agent import`. Then you call it once with
`tasdiq agent test` to test it.

## What do you have?

| What you have                             | Go to                                                       |
| ----------------------------------------- | ----------------------------------------------------------- |
| A command that prints text                | [Text command](#a-command-that-prints-text)                 |
| A command that prints JSON                | [JSON command](#a-command-that-prints-json)                 |
| An HTTP endpoint you can change           | [HTTP endpoint](#an-http-endpoint-you-can-change)           |
| A JSON API, or a cURL command that works  | [cURL command](#a-curl-command)                             |
| A chat API that streams                   | [Stream](#a-stream)                                         |
| A Node function                           | [Node function](#a-node-function)                           |
| A coding agent CLI, such as Claude Code   | [Coding agent](#a-coding-agent-cli)                         |
| A job API, a WebSocket or a slow agent    | [Every transport](#every-transport)                         |

The examples need Node.js and share one project. Create it first, in a new folder:

```sh
mkdir connect-demo && cd connect-demo
tasdiq init . --name connect-demo
```

Tasdiq replaces `{{input}}` with the case input. When the input is an object, `{{input/question}}`
selects one field.

### A command that prints text

```sh
cat > bot.mjs <<'EOF'
console.log(`You asked: ${process.argv[2]}`);
EOF
tasdiq agent add text-bot --stdout text --argv-json '["node","bot.mjs","{{input}}"]'
tasdiq agent test text-bot --input 'Where is my order?'
```

The answer is everything the command prints, without surrounding blank space. `--argv-json` lists
the command and its arguments. No shell runs, so pipes and `$VARIABLES` do not work in it. A command
that reads its question from stdin needs no placeholder: Tasdiq writes the input to stdin when no
argument uses it.

### A command that prints JSON

```sh
cat > json-bot.mjs <<'EOF'
console.log('starting');
console.log(JSON.stringify({ answer: `You asked: ${process.argv[2]}`, tokens: 12 }));
EOF
tasdiq agent add json-bot --stdout json --response-pointer /answer \
  --argv-json '["node","json-bot.mjs","{{input/question}}"]'
tasdiq agent test json-bot --input '{"question":"Where is my order?"}'
```

`--response-pointer` is a [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) to the answer.
Without it, the whole document is the answer. Log lines before the JSON are allowed.

### An HTTP endpoint you can change

The next three examples call this server. Start it in the background:

```sh
cat > server.mjs <<'EOF'
import { createServer } from 'node:http';

const readJson = async (request) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
};

createServer(async (request, response) => {
  const body = await readJson(request);

  if (request.url === '/invoke') {
    const reply = { protocol: 'tasdiq.agent-invocation', output: `You asked: ${body.input}` };
    response.setHeader('content-type', 'application/json').end(JSON.stringify(reply));
  } else if (request.url === '/v1/answer') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ answer: `You asked: ${body.prompt}` }));
  } else {
    const words = ['You asked: ', body.messages.at(-1).content];
    response.setHeader('content-type', 'text/event-stream');
    const send = (choice) => response.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
    for (const content of words) send({ index: 0, delta: { content } });
    send({ index: 0, delta: {}, finish_reason: 'stop' });
    response.end('data: [DONE]\n\n');
  }
}).listen(8787, '127.0.0.1');
EOF
node server.mjs &
SERVER_PID=$!
sleep 1
```

An endpoint that speaks the [native envelope](#the-native-envelope) needs no mapping. `/invoke` does:

```sh
tasdiq agent add http-bot --native-http http://127.0.0.1:8787/invoke
tasdiq agent test http-bot --input 'Where is my order?'
```

Use `--header-env Authorization=AGENT_TOKEN` to send a header from an environment variable.

### A cURL command

Save a request that works, and say which body field takes the input and where the answer is:

```sh
cat > request.curl <<'EOF'
curl http://127.0.0.1:8787/v1/answer \
  -H 'Content-Type: application/json' \
  --data '{"prompt":"replace me","language":"en"}'
EOF
tasdiq agent import request.curl --type curl --as curl-bot \
  --map-body /prompt=/question --response-pointer /answer
tasdiq agent test curl-bot --input '{"question":"Where is my order?"}'
```

`--map-body TARGET=INPUT` takes two JSON Pointers: the body field to replace, then the input field to
put there. When the input is plain text, leave the second one empty: `--map-body /prompt=`. The
`{{input/question}}` notation is only for `agent add`. Without `--response-pointer`, the answer is read
from `/answer`. Tasdiq reads the command as data and never runs it.
[cURL import](../integrations/curl-and-http.md) covers credentials, retries and timeouts.

### A stream

```sh
tasdiq agent add stream-bot --stream-url http://127.0.0.1:8787/v1/chat/completions \
  --stream-format openai-chat \
  --body '{"model":"any","stream":true,"messages":[{"role":"user","content":"{{input}}"}]}'
tasdiq agent test stream-bot --input 'Where is my order?'
kill "$SERVER_PID"
```

Tasdiq joins the streamed text into one answer. The other formats are `ai-sdk-ui` and
`anthropic-messages`. For another event shape, see
[polling and streams](../integrations/polling-and-streams.md).

### A Node function

Wrap the function in a small script. Tasdiq starts it once per case, writes one JSON request to
stdin and reads one JSON reply from stdout:

```sh
cat > support.mjs <<'EOF'
export const answer = async (question) => `You asked: ${question}`;
EOF
cat > agent.mjs <<'EOF'
import { readFileSync } from 'node:fs';
import { answer } from './support.mjs';

const request = JSON.parse(readFileSync(0, 'utf8'));
const output = await answer(request.input);

process.stdout.write(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output }));
EOF
tasdiq agent add node-bot --argv-json '["node","agent.mjs"]'
tasdiq agent test node-bot --input 'Where is my order?'
```

Write logs to stderr, because stdout must hold only the reply. `runAgent` from `@tasdiq/client` does
this for you. See [use a Node function](../integrations/native.md#use-a-node-function).

### A coding agent CLI

This one calls a real model and needs `claude` on `PATH` and an `ANTHROPIC_API_KEY`:

```sh
tasdiq agent add coder --stdout json --response-pointer /result \
  --argv-json '["claude","-p","{{input}}","--output-format","json"]' \
  --env ANTHROPIC_API_KEY --fresh-cwd --timeout 10m
tasdiq agent test coder --input 'Write a haiku about tests.'
```

Three settings matter for any coding agent:

- `--fresh-cwd` starts each attempt in an empty folder. In the project folder, the agent could read
  the expected answers in `tasdiq/` and in old runs under `.tasdiq/`.
- `--env NAME` passes one variable. The agent sees no other variable of yours, and `HOME` is a
  temporary folder, so a login saved in your home folder does not work. Use an API key.
- `--timeout` is 60 seconds unless you set it. Coding tasks often take longer.

For a CLI that prints only its answer, use `--stdout text` without `--response-pointer`. To grade the
files an agent writes, start the CLI from a Node script and return the files as
[artifacts](../specs/agent-contract.md#artifacts).

## The native envelope

Every transport ends in the same two documents. Tasdiq sends:

```json
{
  "protocol": "tasdiq.agent-invocation",
  "run_id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "case_id": "refund",
  "input": "How long does a refund take?"
}
```

The agent replies with `output`, or with `error` when it could not answer:

```json
{ "protocol": "tasdiq.agent-invocation", "output": "5 days" }
```

```json
{ "protocol": "tasdiq.agent-invocation", "error": { "message": "Search is down." } }
```

A native agent reads and writes these itself, and can add a [trace](../specs/trace-schema.md) so that
[tool metrics](./metrics.md#tool-calls) work. For the other agents, the flags you pass tell Tasdiq how
to translate. The [agent contract](../specs/agent-contract.md) has every field.

## Every transport

Pass exactly one of these flags to `agent add`:

| Flag                                    | What it calls                                                                                       | Guide                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `--argv-json`                           | A command per case. Native envelope, or `--stdout text` or `json`.                                  | [Native agents](../integrations/native.md)                            |
| `--native-command`                      | The same, from one string that Tasdiq splits into arguments.                                        | [Native agents](../integrations/native.md)                            |
| `--native-http`                         | An HTTP endpoint that speaks the native envelope.                                                   | [Native agents](../integrations/native.md#native-http)                |
| `--stream-url`                          | An SSE or JSON Lines response.                                                                      | [Streams](../integrations/polling-and-streams.md)                     |
| `--background-command`                  | A local HTTP server that Tasdiq starts once per run.                                                | [Managed processes](../integrations/cli-processes.md#background-service) |
| `--jsonl-command`                       | One process per run that takes a request per line.                                                  | [Managed processes](../integrations/cli-processes.md)                 |
| `--websocket-url`                       | A WebSocket that exchanges JSON messages.                                                           | [WebSockets](../integrations/websockets.md)                           |
| `--callback-trigger-url`                | An agent that accepts the work and posts the answer back later.                                     | [Callbacks](../integrations/callbacks.md)                             |
| none, use `agent import --type curl`    | Any JSON API, from a cURL command. Also job APIs you must poll.                                     | [cURL and HTTP](../integrations/curl-and-http.md)                     |
| none, use `agent import --type json`    | A complete agent file.                                                                              | [The agent file](#the-agent-file)                                     |

`tasdiq help agent add` groups all options by transport.

In a terminal, `tasdiq agent add` without flags asks for each value.

## Where a command runs

| Agent                                                 | Starts in                                             |
| ----------------------------------------------------- | ----------------------------------------------------- |
| `--argv-json`, `--native-command`, `--jsonl-command`, `--background-command` | The project root, also when you run Tasdiq in a subfolder. |
| Any of them with `--cwd support`                      | That folder of the project.                           |
| `--argv-json` or `--native-command` with `--fresh-cwd` | A new empty folder for each attempt, removed afterwards. |
| A case that runs in a [worker directory](../concepts/eval-lifecycle.md#lifecycle-hooks-and-worker-directories) | The worker directory, for commands started per case. |

Use `--fresh-cwd` when the agent writes files, when cases run at the same time and could touch the
same files (the default is 4 at once), and for coding agents that could otherwise read expected
answers under `.tasdiq`. It is a clean starting folder, not a sandbox: the process can still open any
path your user can. For isolation, use
[Vercel Sandbox](../integrations/native.md#run-in-vercel-sandbox).

With the default folder or `--fresh-cwd`, Tasdiq finds script arguments such as `bot.mjs` or `src/bot`
in the project. With `--cwd`, only arguments that start with `./` or `../` are taken from the project
root, and the others are passed as written.

## Variables, secrets and settings

A command gets `PATH`, a temporary `HOME` and `TMPDIR`, and the variables you name. Nothing else from
your shell reaches it.

| Flag                                | What Tasdiq saves                | Hidden in stored runs |
| ----------------------------------- | -------------------------------- | --------------------- |
| `--env API_KEY=SUPPORT_API_KEY`     | The name `SUPPORT_API_KEY`       | yes                   |
| `--env API_KEY`                     | The same as `API_KEY=API_KEY`    | yes                   |
| `--header-env Authorization=TOKEN`  | The name `TOKEN`, for a header   | yes                   |
| `--env-literal LOG_LEVEL=debug`     | The value `debug`, as plain text | no                    |

Tasdiq reads the value when the agent runs. The part after `=` in `--env` and `--header-env` is always
a variable name. Tasdiq refuses a value there without printing it.

Use `--env` for secrets and `--env-literal` for settings. Tasdiq hides every value it reads through
`--env`, so binding `DEBUG=1` would hide every `1` in your results. Tasdiq refuses a literal that looks
like a credential, and a credential in the command itself, such as `--token VALUE`.

## The agent file

`agent add` writes `tasdiq/agents/<id>.json`. Some settings have no flag. Edit the file for those:

```json
{
  "schema": "tasdiq.agent",
  "id": "text-bot",
  "name": "text-bot",
  "transport": {
    "kind": "mapped_cli",
    "lifecycle": "per_case",
    "argv": ["node", "bot.mjs", "{{input}}"],
    "stdout": "text"
  },
  "timeouts": { "attempt_ms": 120000 },
  "retry": { "retries": 2, "backoff": { "kind": "none" } },
  "limits": { "response_bytes": 1048576 }
}
```

| Field                    | Default             | Meaning                                                                                 |
| ------------------------ | ------------------- | --------------------------------------------------------------------------------------- |
| `timeouts.attempt_ms`    | 60000               | One whole call. `--timeout` sets it. A test's `defaults.timeout_ms` overrides it.       |
| `timeouts.connect_ms`    | 10000               | Opening the connection. HTTP only.                                                      |
| `timeouts.first_byte_ms` | `attempt_ms`        | Waiting for the reply to start. HTTP and processes that serve a whole run.                                              |
| `timeouts.idle_ms`       | `attempt_ms`        | Silence inside a reply. HTTP and processes that serve a whole run.                      |
| `timeouts.run_ms`        | none                | The life of a process that serves a whole run.                                          |
| `retry.retries`          | 0                   | Extra attempts after an invocation error. An `error` reply is never retried.            |
| `retry.backoff`          | needed with `retry` | `{ "kind": "none" }`. HTTP agents can also use `fixed` with `delay_ms`.                                             |
| `limits.response_bytes`  | 10485760            | Largest stdout or response body.                                                        |
| `limits.artifact_count`  | 64                  | Most files in one reply. `artifact_bytes` and `total_artifact_bytes` limit their size.  |
| `redaction`              | none                | More places to hide: `headers`, `query`, `argv_positions` and `event_pointers`.         |

Tasdiq refuses a field that the transport does not support. WebSockets keep their timeouts inside
`transport`. `tasdiq schema print tasdiq.agent` prints the full schema.

After editing the file by hand, accept the change:

```sh
tasdiq project sync --dry-run
tasdiq project sync --yes
```

You can also move a file between projects:

```sh
tasdiq agent import ./agent.json --type json --as support
```

The source may be a file, an HTTP(S) URL, or `-` for stdin.

## Test an agent

```sh
tasdiq agent test text-bot --input 'hello'
tasdiq agent test text-bot --input-file ./input.json
```

`--input` takes JSON. Text that is not JSON is read as plain text. If it looks like broken JSON, such as
`True`, the result has the warning `value_read_as_text`. `--input-file -` reads stdin. A failed call
exits 4 and names the cause. See
[agent transport failures](../reference/errors.md#agent-transport-failures).

The call is not saved. `--record` saves it as a run, and `--watch` shows progress in human output.

## Replace, rename or remove an agent

```sh
tasdiq agent add text-bot --stdout text --argv-json '["node","bot-v2.mjs","{{input}}"]' --replace --dry-run
tasdiq agent rename text-bot faq-bot
tasdiq agent remove json-bot
```

`--replace` replaces the whole definition and resets the fields you leave out. Tests keep pointing to
the agent. `remove` refuses an agent that a test uses. Move the test first with
`tasdiq test edit <test-id> --agent <other>`, or pass `--cascade` to delete the tests and their direct
cases too. In scripts, `--cascade` also needs `--yes`.

Next: [write tests](./tests-and-datasets.md).
