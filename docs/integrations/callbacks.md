# Callbacks

Use a callback when one answer takes longer than an HTTP request should stay open. Tasdiq sends the case to your
service, your service answers `202` at once, and later it posts the result to an address that Tasdiq gave it. The
result can include a trace and the files that the agent wrote.

If you do not have such a service yet, [`@tasdiq/client`](./tasdiq-client.md) has one you can use.

## Example

This service waits one second, and then posts an answer with one file inline and one file that Tasdiq must fetch:

```sh
cat > agent-server.mjs <<'EOF'
import { createServer } from 'node:http';

const server = createServer(async (request, response) => {
  if (request.url === '/artifacts/notes-1') {
    response.writeHead(200, { 'content-type': 'text/markdown' }).end('# Notes\n');
    return;
  }

  let body = '';
  for await (const chunk of request) body += chunk;
  const invocation = JSON.parse(body);
  response.writeHead(202).end();

  setTimeout(async () => {
    try {
      await fetch(invocation.callback.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${invocation.callback.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          protocol: 'tasdiq.agent-completion',
          run_id: invocation.run_id,
          case_id: invocation.case_id,
          output: 'Wrote src/answer.ts',
          artifacts: [
            {
              kind: 'inline',
              path: 'src/answer.ts',
              media_type: 'text/typescript',
              encoding: 'utf8',
              content: 'export const answer = 42;\n',
            },
            { kind: 'reference', path: 'notes.md', id: 'notes-1' },
          ],
        }),
      });
    } catch (error) {
      console.error('Completion delivery failed:', error);
    }
  }, 1000);
});

server.listen(8790, '127.0.0.1');
EOF

cat > agent.json <<'EOF'
{
  "schema": "tasdiq.agent",
  "id": "async-coder",
  "name": "Async coder",
  "transport": {
    "kind": "callback",
    "lifecycle": "external",
    "trigger": { "url": "http://127.0.0.1:8790/runs", "method": "POST" },
    "idempotency_header": "Idempotency-Key",
    "artifact_fetch": { "url": "http://127.0.0.1:8790/artifacts/{{artifact_id}}", "method": "GET" }
  },
  "timeouts": { "attempt_ms": 600000 },
  "retry": { "retries": 2, "backoff": { "kind": "none" } }
}
EOF

node agent-server.mjs &
sleep 1
tasdiq agent import ./agent.json --type json --as async-coder
tasdiq agent test async-coder --input 'write answer.ts' --output json
kill $!
```

`response.artifacts` in the output has both files. Tasdiq fetched `notes.md` from `/artifacts/notes-1`.

## Use flags instead of a file

This writes the same agent without the `retry` block:

```sh
tasdiq agent add async-coder-2 \
  --callback-trigger-url http://127.0.0.1:8790/runs \
  --callback-artifact-url 'http://127.0.0.1:8790/artifacts/{{artifact_id}}' \
  --idempotency-header Idempotency-Key --timeout 10m
```

| Option                                | Meaning                                                                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--callback-trigger-method`           | `POST` (the default) or `PUT`.                                                                                                                    |
| `--header`, `--header-env`, `--query` | Headers and query values of the trigger. Repeatable. Put credentials in `--header-env`.                                                           |
| `--callback-artifact-url`             | Where to fetch a file that the result only names. Contains `{{artifact_id}}`.                                                                     |
| `--callback-trace-url`                | Where to fetch a trace that the result only names. Contains `{{trace_ref}}`.                                                                      |
| `--callback-port`                     | The local port that receives results. The default is a free one.                                                                                  |
| `--callback-public-url`               | The address your service uses to reach that port. Needed when the service runs on another machine, with a tunnel or a proxy in front of the port. |
| `--timeout`                           | How long to wait for the result. The default is 60 seconds.                                                                                       |

There is no flag for retries. Set [`retry`](../cli/agents.md#the-agent-file) in the agent file.

## How it works

The [agent contract](../specs/agent-contract.md#callback-transport) defines both messages.

1. Tasdiq registers a callback for the case, then sends the request envelope plus
   `callback: { "url", "token" }` to `trigger`. Any `2xx` is accepted. A `3xx` or `4xx` ends the
   case as an `http_status` invocation error. A `5xx`, `408` or `429` is retried within
   `retry.retries`, but only when `idempotency_header` is set: Tasdiq then sends the same
   SHA-256 key of the run and case ids on every try, so your service can drop a duplicate.
   Tasdiq does not retry when it cannot tell whether your service got the request, for example
   after a timeout or a dropped connection.
2. Your service posts the completion to `callback.url` with `Authorization: Bearer <token>` and
   `Content-Type: application/json`. The receiver answers:

   | Status | Meaning                                                                |
   | ------ | ---------------------------------------------------------------------- |
   | `202`  | Accepted. The body is `{ "accepted": true }`.                          |
   | `400`  | Malformed JSON, not a valid completion, or `run_id`/`case_id` mismatch |
   | `401`  | Wrong or missing bearer token.                                         |
   | `404`  | No case is waiting at this path, for example after a timeout.          |
   | `409`  | A completion for this case was already accepted.                       |
   | `413`  | The body is larger than `limits.response_bytes` (default 10 MiB).      |
   | `415`  | The content type is not `application/json`.                            |

   Retry a post on network errors and `5xx`. Do not retry `4xx`.

3. Tasdiq fetches reference artifacts through `artifact_fetch` and a `trace_ref` through
   `trace_fetch`, enforces the artifact caps, and records an ordinary response envelope with
   inline artifacts only. Text that decodes as UTF-8 is stored with `encoding: "utf8"`; anything
   else is stored as base64.

Metrics then see the artifacts in the metric request. A command metric reads them as files under
`artifact_dir`; see the [metric contract](../specs/metric-contract.md).

## Security and limits

- The token is 32 random bytes, valid for one accepted completion, compared in constant time, and
  never logged. Tasdiq hides it from stored evidence.
- The local receiver binds `127.0.0.1` only. It listens while at least one case is waiting and
  stops otherwise.
- The trigger carries the token and the agent sends it back to `receiver.public_url`, so both
  must use HTTPS unless they are loopback. The
  [network rules](./curl-and-http.md#network-rules) for HTTP transports apply to the
  trigger and both fetch templates: no private address ranges, no cross-origin redirects, and
  `{{artifact_id}}` or `{{trace_ref}}` only in the path, query or headers.
- Use `{ "from_env": "NAME" }` references for credentials in any of the three templates.
- `limits.artifact_count` (default 64), `limits.artifact_bytes` (default 4 MiB) and
  `limits.total_artifact_bytes` (default 16 MiB) bound the artifacts. A fetched artifact over
  `artifact_bytes` stops downloading at the cap. Going over any cap is `output_cap_exceeded`; a
  repeated artifact path is `invalid_envelope`.

## Cancellation and stable errors

`timeouts.attempt_ms` (default 60 seconds) bounds the whole case: trigger, the wait for the
completion, and the fetches. Raise it for long agent turns. When it passes the case is a `timeout`
invocation error; Ctrl-C makes it `cancelled`. Either way the registration is released, so a late
post gets `404`. Tasdiq cannot stop the remote work; your service should time out on its own.

See [Agent transport failures](../reference/errors.md#agent-transport-failures) for the
`details.invocation_code` values.
