# WebSockets

Use this for a WebSocket that exchanges JSON text messages, where every message has an id that ties the reply to
the request. Socket.IO, GraphQL subscriptions and binary messages are not supported.

## Example

This server uses the `ws` package:

```sh
npm install ws
cat > ws-server.mjs <<'EOF'
import { WebSocketServer } from 'ws';

const server = new WebSocketServer({ host: '127.0.0.1', port: 8792 });

server.on('connection', (socket) => {
  socket.on('message', (data) => {
    const { request_id, question } = JSON.parse(data);
    socket.send(JSON.stringify({ request_id, type: 'acknowledgement' }));
    socket.send(JSON.stringify({ request_id, output: `You asked: ${question}` }));
  });
});
EOF
node ws-server.mjs &
sleep 1
attest agent add support-ws --websocket-url ws://127.0.0.1:8792 \
  --websocket-lifecycle per_run --connection-mode multiplexed \
  --request-template '{"request_id":"{{request_id}}","question":"{{input/question}}"}' \
  --request-id-pointer /request_id \
  --acknowledgement-pointer /type --acknowledgement-value '"acknowledgement"' \
  --response-pointer /output --error-pointer /error \
  --attempt-timeout 30s
attest agent test support-ws --input '{"question":"Where is my order?"}'
kill $!
```

## Messages

Attest sends the template with `{{request_id}}` and the input filled in. It adds `protocol` and the
[native request](../cli/agents.md#the-native-envelope) as `request`:

```json
{
  "request_id": "ws-1",
  "question": "Where is my order?",
  "protocol": "attest.websocket-request",
  "request": {
    "protocol": "attest.agent-invocation",
    "run_id": "...",
    "case_id": "...",
    "input": { "question": "Where is my order?" }
  }
}
```

The server must send, each with the same id:

1. An acknowledgement, before it starts the work. `--acknowledgement-value` says what it looks like. The default
   is `"acknowledgement"`.
2. One reply, with a value at `--response-pointer` or at `--error-pointer`. With `--trace-pointer`, a trace may
   come before it.

A message with an unknown, missing or finished id ends the case with an error. Every pointer must be different.

## Options

| Option                       | Meaning                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `--websocket-lifecycle`      | `per_case` opens a connection per case. `per_run` shares one.                                          |
| `--connection-mode`          | `serial` sends one request at a time. `multiplexed` allows several, in any order, and needs `per_run`. |
| `--subprotocol <token>`      | The subprotocol that the server must choose.                                                           |
| `--header-env NAME=VARIABLE` | A header of the opening request, such as `Authorization`, from an environment variable.                |
| `--open-timeout`             | Opening the connection.                                                                                |
| `--idle-timeout`             | Silence between messages.                                                                              |
| `--ping-interval`            | How often to ping. Must be shorter than `--idle-timeout`.                                              |
| `--attempt-timeout`          | The whole request.                                                                                     |
| `--close-timeout`            | Closing the connection.                                                                                |

Attest retries only when the connection could not be opened. After it has sent a message, the server may already be
working, so Attest never sends it again. Ctrl+C closes the connection. Attest sends no cancel message.

A URL cannot contain a credential. `Authorization` must come from `--header-env`, and then the address must be
`wss://` unless it is on loopback. The [network rules](./curl-and-http.md#network-rules) apply.
