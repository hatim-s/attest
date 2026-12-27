# Managed processes

Use these when starting a process for every case is too slow. Attest starts one process per run and stops it at
the end:

- A [JSONL bridge](#jsonl-bridge) reads one request per line on stdin and writes one reply per line on stdout.
- A [background service](#background-service) is a local HTTP server.

Both start in the project root, or in the folder you pass with `--cwd`. For a process per case, see
[native agents](./native.md).

## JSONL bridge

```sh
cat > bridge.mjs <<'EOF'
import { createInterface } from 'node:readline';

const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line.trim() === '') continue;
  const { type, request_id, request } = JSON.parse(line);

  if (type === 'cancel') send({ type: 'cancelled', request_id });
  else {
    const response = { protocol: 'attest.agent-invocation', output: request.input };
    send({ type: 'response', request_id, response });
  }
}
EOF
attest agent add jsonl-echo --jsonl-command 'node ./bridge.mjs' \
  --bridge-concurrency serial --cancel-grace 1s --timeout 30s
attest agent test jsonl-echo --input hello
```

Attest writes these lines:

```json
{ "type": "request", "request_id": "req-1", "request": { "protocol": "attest.agent-invocation", "run_id": "...", "case_id": "...", "input": "hello" } }
{ "type": "cancel", "request_id": "req-1" }
```

Answer each with the same `request_id`:

```json
{ "type": "response", "request_id": "req-1", "response": { "protocol": "attest.agent-invocation", "output": "hello" } }
{ "type": "cancelled", "request_id": "req-1" }
```

- Write logs to stderr. Every other line on stdout must be one of these frames. An unknown, missing or repeated
  id ends the session.
- `--bridge-concurrency serial` sends one request at a time. With `multiplexed`, several can be open, and you may
  answer in any order.
- After a timeout or Ctrl+C, Attest sends `cancel` and waits for `--cancel-grace`. If the bridge does not answer,
  Attest stops the process.
- A line over the size limit fails the open requests and stops the process, because Attest cannot tell which
  request it belonged to. The next case starts a new one. If the new process does it again before it accepts a
  request, Attest does not start it again in this run.
- Requests are never retried.

## Background service

```sh
cat > server.mjs <<'EOF'
import { createServer } from 'node:http';

createServer(async (request, response) => {
  if (request.url === '/ready') return response.end('ok');
  if (request.url === '/shutdown') return response.end('bye', () => process.exit(0));

  let body = '';
  for await (const chunk of request) body += chunk;
  const { input } = JSON.parse(body);
  response.setHeader('content-type', 'application/json').end(JSON.stringify({ output: input }));
}).listen(8787, '127.0.0.1');
EOF
attest agent add local-service --background-command 'node ./server.mjs' \
  --readiness-http http://127.0.0.1:8787/ready \
  --invoke-url http://127.0.0.1:8787/invoke \
  --shutdown-url http://127.0.0.1:8787/shutdown \
  --response-pointer /output --stop-timeout 5s --timeout 30s
attest agent test local-service --input hello
```

Attest starts the command, waits until it is ready, and posts the
[request envelope](../cli/agents.md#the-native-envelope) to `--invoke-url` for each case. At the end it calls
`--shutdown-url`, if you set one, and then stops the process with its children. `--stop-timeout` is how long the
process gets to exit.

Say how to know that it is ready with exactly one of `--readiness-http <url>`, `--readiness-tcp <host:port>` or
`--readiness-stderr <regex>`. All addresses must be on loopback.

## Limits

`--timeout` limits one request. `timeouts.run_ms` in [the agent file](../cli/agents.md#the-agent-file) limits the
life of the process, and `limits` there sets the largest line and the number of events.
`--env` and `--env-literal` pass [variables](../cli/agents.md#variables-secrets-and-settings).
