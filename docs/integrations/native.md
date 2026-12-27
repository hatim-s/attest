# Native agents

A native agent reads one [request envelope](../cli/agents.md#the-native-envelope) and writes one
response envelope, so it needs no mapping. Use it when you can change the agent's code. For a command
or an API you cannot change, see [connect your agent](../cli/agents.md).

## Use a Node function

`@tasdiq/client` handles the envelope for you. It is not on npm yet, so install it from the source
checkout. In the checkout, build the packages:

```sh
bun run release:pack
```

Then, in your project, install the two archives with the path of your checkout:

```sh
npm install /path/to/tasdiq/dist/release/tasdiq-{client,contracts}-*.tgz
```

`agent.mjs`:

```js
import { runAgent } from '@tasdiq/client/node';

await runAgent(async (input) => {
  console.log('Received a case');
  return { output: input };
});
```

```sh
tasdiq agent add echo --argv-json '["node","agent.mjs"]'
tasdiq agent test echo --input hello
```

`runAgent` keeps stdout for the reply and sends `console.log` to stderr. It ends the process when the
reply is written, even if a timer or a connection is still open. Finish your writes and your cleanup
before the handler returns.

The handler returns `{ output }` or `{ error: { message, code? } }`, and may add `trace` and
`artifacts`. A handler that throws becomes an `error` reply. Its second argument has `runId`,
`caseId`, `story` and an abort `signal`.

`serveAgent` serves the same handler over HTTP. It listens on loopback, on a free port unless you pass
`port`:

`server.mjs`:

```js
import { serveAgent } from '@tasdiq/client/node';

const server = await serveAgent({
  port: 8791,
  handler: async (input) => ({ output: input }),
});
console.log(server.url);
```

```sh
node server.mjs &
sleep 1
tasdiq agent add echo-http --native-http http://127.0.0.1:8791
tasdiq agent test echo-http --input hello
kill $!
```

## Write the envelope yourself

In any language, read stdin to the end, parse it, and write one JSON document to stdout. This is the
whole protocol in Python:

```sh
cat > agent.py <<'EOF'
import json, sys

request = json.load(sys.stdin)
json.dump({"protocol": "tasdiq.agent-invocation", "output": request["input"]}, sys.stdout)
EOF
tasdiq agent add python-echo --argv-json '["python3","agent.py"]'
tasdiq agent test python-echo --input hello
```

- Write logs to stderr. Anything else on stdout breaks the reply.
- Exit 0 when you wrote a reply, also when the reply is an `error`.
- An `error` reply means the agent understood the case and could not answer. The case fails. Invalid
  JSON, another exit code or a timeout means the case could not be graded.

The [agent contract](../specs/agent-contract.md) has every field.

## Native HTTP

```sh
tasdiq agent add native-api --native-http https://agent.example.com/invoke \
  --header-env Authorization=AGENT_API_TOKEN --timeout 30s
```

Tasdiq sends the request envelope with `POST` and expects a response envelope with status 200. Set
`AGENT_API_TOKEN` where you run Tasdiq. Only its name is saved. The
[network rules](./curl-and-http.md#network-rules) apply.

## Map stdin

A `--stdout text` or `--stdout json` command gets its input from `{{input}}` in the arguments. When no
argument uses it, Tasdiq writes the input to stdin. `--stdin` sets a template instead, as plain text or
as a JSON object:

```sh
cat > read-stdin.mjs <<'EOF'
import { readFileSync } from 'node:fs';
const { prompt } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({ answer: `You asked: ${prompt}` }));
EOF
tasdiq agent add stdin-bot --argv-json '["node","read-stdin.mjs"]' \
  --stdin '{"prompt":"{{input/question}}"}' --stdout json --response-pointer /answer
tasdiq agent test stdin-bot --input '{"question":"Where is my order?"}'
```

`--error-pointer` and `--trace-pointer` select an error or an Tasdiq trace from the JSON. If the output
has log lines after the reply, the last complete object or array that starts at the beginning of a line
wins. In a [story](../cli/tests-and-datasets.md#stories), the command gets only the input of the
current turn.

## Run in Vercel Sandbox

`--sandbox-json` runs each case of a command in its own remote [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox).
It needs network access and
[Vercel credentials](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#vercel-sandbox-credentials).

```sh
tasdiq agent add remote-echo \
  --argv-json '["node","./agent.mjs"]' \
  --sandbox-json '{"kind":"vercel","files":[{"source":"agent.mjs","destination":"agent.mjs"}],"artifacts":[{"source":"result.json","destination":"result.json"}],"artifact_directory":".tasdiq/artifacts"}' \
  --timeout 30s
```

| Field                | Required         | Meaning                                                                                          |
| -------------------- | ---------------- | ------------------------------------------------------------------------------------------------ |
| `files`              | yes              | Files to upload: `source` in the project, `destination` in the sandbox, optional numeric `mode`. |
| `image`              | no               | Sandbox image. The default is `vercel/sandbox/universal`.                                        |
| `artifacts`          | no               | Files to download after the command ends.                                                        |
| `artifact_directory` | with `artifacts` | Where they go in the project. Not needed when the eval has worker directories.                   |

- Tasdiq copies only the files you list. It does not expand globs, copy folders, follow symbolic links
  or read the arguments to find files. List every file the command needs.
- The working folder is `/vercel/sandbox/workspace`. `--cwd` is relative to it, and `--fresh-cwd` is
  not allowed.
- Downloads go to `<artifact_directory>/<run-id>/<case-number>/`, or to the worker directory. For
  `agent test`, the last folder is `connection-test`.
- `limits.response_bytes` in the agent file limits each file and the total in each direction.
- Retries of a case reuse its sandbox, so they see the files of the earlier attempt. The sandbox stops
  before the `after_case` hook.

## Safety

- A command runs as you, with your files and your network. Tasdiq does not isolate it.
- Do not put a credential in the arguments. Other processes can see them. Use `--env` or
  `--header-env`.
- Tasdiq limits the size of stdout and response bodies, and hides the secret values it knows before it
  stores anything.
- Ctrl+C or SIGTERM cancels a call and stops the process with its children.
