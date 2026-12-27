# Polling and streams

Use polling for an API that takes a job and must be asked for the result. Use a stream for an API that sends
its answer in pieces, as server-sent events (SSE) or JSON Lines.

## Chat streams

For the three common chat formats, name the format and give the request body:

```sh
tasdiq agent add chat --stream-url https://api.example.com/v1/chat/completions \
  --stream-format openai-chat --header-env Authorization=CHAT_AUTHORIZATION \
  --body '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"{{input}}"}]}'
```

`CHAT_AUTHORIZATION` holds the complete header value, such as `Bearer abc`. Tasdiq joins the text and ignores
tool-call events.

| `--stream-format`    | Protocol                                                                              |
| -------------------- | ------------------------------------------------------------------------------------- |
| `openai-chat`        | [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat) |
| `ai-sdk-ui`          | [AI SDK UI messages](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol)               |
| `anthropic-messages` | [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/streaming) |

`tasdiq agent import --type curl` takes `--stream-format` too, and keeps the request of the cURL command.
[Connect your agent](../cli/agents.md#a-stream) has an example with a local server.

If the connection closes before the format's final event, the case is an error. The message contains the text
that arrived.

## Other streams

For your own event format, say which event is the last one and where the answer is:

```sh
cat > stream-server.mjs <<'EOF'
import { createServer } from 'node:http';

createServer((request, response) => {
  const events = [{ type: 'delta', delta: 'hel' }, { type: 'delta', delta: 'lo' }, { type: 'result' }];
  response.setHeader('content-type', 'text/event-stream');
  for (const event of events) response.write(`event: message\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}).listen(8788, '127.0.0.1');
EOF
node stream-server.mjs &
sleep 1
tasdiq agent add stream-agent --stream-url http://127.0.0.1:8788/events \
  --stream-framing sse --event-name message \
  --terminal-pointer /type --terminal-value '"result"' \
  --response-pointer /output --error-pointer /error \
  --incremental-output-pointer /delta --incremental-output-mode text
tasdiq agent test stream-agent --input hi
kill $!
```

| Option                                   | Meaning                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `--stream-framing`                       | `sse`, or `jsonl` for one JSON object per line.                                                                           |
| `--event-name`                           | Read only SSE events with this name.                                                                                      |
| `--terminal-pointer`, `--terminal-value` | The last event is the one with this value at this place. The default is `"result"` at `/type`. Repeat the value for more. |
| `--response-pointer`                     | The answer in the last event. When it is missing there, Tasdiq uses the collected pieces.                                 |
| `--incremental-output-pointer`           | The piece in each event.                                                                                                  |
| `--incremental-output-mode`              | `text` joins strings. `array` collects JSON values.                                                                       |
| `--error-pointer`, `--trace-pointer`     | An error or an Tasdiq trace in the last event.                                                                            |

Without `--body`, Tasdiq posts the [native request](../cli/agents.md#the-native-envelope). Each `data:` value, or
each line, must be JSON. SSE comment lines keep the connection alive.

## Polling

Polling starts from a cURL command that submits the job:

```sh
cat > submit.curl <<'EOF'
curl 'http://127.0.0.1:8789/jobs' \
  -H 'Content-Type: application/json' \
  --data-raw '{"prompt":"replace-me"}'
EOF
cat > job-server.mjs <<'EOF'
import { createServer } from 'node:http';

let polls = 0;

createServer((request, response) => {
  const done = request.method === 'GET' && (polls += 1) > 1;
  const running = { job_id: 'job-1', status: 'running' };
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(done ? { status: 'completed', answer: 'hello' } : running));
}).listen(8789, '127.0.0.1');
EOF
node job-server.mjs &
sleep 1
tasdiq agent import submit.curl --type curl --as polling-agent \
  --map-body /prompt=/question --response-pointer /answer --error-pointer /error \
  --poll-job-id-pointer /job_id \
  --poll-status-url-template 'http://127.0.0.1:8789/jobs/{{job_id}}' \
  --poll-status-pointer /status --poll-success '"completed"' --poll-failure '"failed"' \
  --poll-minimum-interval 250ms --poll-maximum-interval 2s \
  --idempotency-header Idempotency-Key --attempt-timeout 30s --retries 2
tasdiq agent test polling-agent --input '{"question":"hello"}'
kill $!
```

| Option                                               | Meaning                                                                                                                                      |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--poll-job-id-pointer`                              | The job id in the first reply.                                                                                                               |
| `--poll-status-url-template`                         | The address to ask. Or `--poll-status-url-pointer`, when the first reply has the address. It must have the same origin as the first request. |
| `--poll-status-pointer`                              | The state in each status reply.                                                                                                              |
| `--poll-success`, `--poll-failure`                   | States that end the job, as JSON values. Repeatable.                                                                                         |
| `--poll-minimum-interval`, `--poll-maximum-interval` | The wait starts at the minimum and doubles up to the maximum. `Retry-After` is respected within these limits.                                |
| `--idempotency-header`                               | A header with a stable key per case, so that your service can drop a repeated submission.                                                    |

The answer and the error are read from the last status reply. `--attempt-timeout` covers the submission and all
waiting. Tasdiq repeats a submission only when `--idempotency-header` is set and no job id has arrived. When a
run is cancelled, Tasdiq stops asking, but the job goes on.

Credentials, limits and the [network rules](./curl-and-http.md#network-rules) are the same as for other HTTP
agents.
