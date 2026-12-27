# cURL and HTTP

Use this for a JSON API that does not speak the [native envelope](../cli/agents.md#the-native-envelope). You
give Tasdiq a cURL command that works, and say where the input goes and where the answer is.
[Connect your agent](../cli/agents.md#a-curl-command) has a first example that you can run. This page adds
credentials, errors, retries and limits.

## Example

```sh
cat > request.curl <<'EOF'
curl 'https://api.example.com/v1/answer' \
  -H 'Authorization: Bearer replace-me' \
  -H 'Content-Type: application/json' \
  --data-raw '{"prompt":"replace-me"}'
EOF
tasdiq agent import ./request.curl --type curl --as support-http \
  --map-body /prompt=/question \
  --header-env Authorization=SUPPORT_API_TOKEN \
  --response-pointer /answer --error-pointer /error \
  --attempt-timeout 30s --retries 2 --retry-delay 250ms
tasdiq show agent support-http
```

Importing reads the file and calls nothing. The agent file holds `{ "from_env": "SUPPORT_API_TOKEN" }`, not
the captured token. The cURL file may hold any text in place of the token, or no such header at all.
Set the variable with the full header value, including `Bearer`, and try it:

```sh
export SUPPORT_API_TOKEN='Bearer your-real-token'
tasdiq agent test support-http --input '{"question":"What is your refund policy?"}'
```

If your variable holds only the token, use `--bearer-env SUPPORT_API_TOKEN` instead of `--header-env`.

## Map the request

| Option                         | What it does                                                                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--map-body /prompt=/question` | Puts the input field `question` into the body field `prompt`. The body field must exist. `/prompt=` sends the whole input, for a case whose input is plain text. Repeatable. |
| `--header-env NAME=VARIABLE`   | Reads a header from an environment variable, and adds the header if the cURL file does not have it.                                                                          |
| `--query-env NAME=VARIABLE`    | The same for a query value.                                                                                                                                                  |
| `--bearer-env VARIABLE`        | Sends `Authorization: Bearer` with the value of the variable.                                                                                                                |
| `--allow-literal NAME`         | Keeps a captured value that is not a secret although its name looks like one.                                                                                                |
| `--request-cap-bytes <n>`      | Largest request.                                                                                                                                                             |

Pointers follow [RFC 6901](https://www.rfc-editor.org/rfc/rfc6901): `/a/0/b` selects nested values, `~1` means
`/` and `~0` means `~`. In a pointer that reads a value, such as `--response-pointer /messages/-1/content`,
`-1` is the last entry of a list.

An input field can also be part of the URL path or of a query value. Write the placeholder in the cURL file:
`curl 'https://api.example.com/v1/orders/{{input/order_id}}'`.

## Captured credentials

Tasdiq refuses a captured value whose name looks like a credential. It compares whole parts of the name, so
`monkey` is not a key.

| Names with a part such as                                                                   | In a header or query value                  | In a body field                                                         |
| ------------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------- |
| `authorization`, `cookie`, `credential`, `passwd`, `password`, `secret`, `token`, `api_key` | Use `--header-env` or `--query-env`         | Delete the field, and send the credential in a header                   |
| `auth`, `jwt`, `pwd`, `sig`, `signature`, or a last part `key`                              | The same, or keep it with `--allow-literal` | Delete it, fill it with `--map-body`, or keep it with `--allow-literal` |

A header value that starts with `Bearer` or `Basic` belongs to the first group, whatever its name. A body field
called only `key` is allowed.

No list of names is complete. The preview shows every value that stays in the file, and `warnings` names them.
Check them before you commit. Tasdiq cannot tell whether a part of a URL path is secret.

## Read the reply

| Option                        | What it selects                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `--response-pointer /answer`  | The answer. `/answer` is the default. Not needed with `--stream-format`.                            |
| `--error-pointer /error`      | A string, or an object with `message` and an optional `code`. When present, the case fails with it. |
| `--trace-pointer /trace`      | An Tasdiq trace.                                                                                    |
| `--remote-job-id-pointer /id` | An id to store with the result, so that you can find the request in the provider's logs.            |
| `--stream-format openai-chat` | Reads a [chat stream](./polling-and-streams.md#chat-streams) instead of one JSON reply.             |
| `--response-cap-bytes <n>`    | Largest response body.                                                                              |

For an API that accepts a job and must be asked for the result, see [polling](./polling-and-streams.md#polling).

## Timeouts and retries

| Option                                      | Limit                                     |
| ------------------------------------------- | ----------------------------------------- |
| `--connect-timeout <duration>`              | DNS, connection and TLS.                  |
| `--first-byte-timeout <duration>`           | Until the response headers arrive.        |
| `--body-timeout <duration>`                 | Silence while the body arrives.           |
| `--attempt-timeout <duration>`              | The whole attempt.                        |
| `--retries <n>`, `--retry-delay <duration>` | Extra attempts, and the wait before each. |

Tasdiq retries only when it knows that a new request is safe: the first one never left, or the server answered
with a status that allows it. It does not retry after a timeout or a broken connection, because the agent may
already be working. An `error` in the reply is a result, so it is not retried.

## What the import accepts

One URL, one of `GET`, `POST`, `PUT`, `PATCH` or `DELETE`, headers, query values, and one body. The body can be
JSON, plain text or a URL-encoded form, inline or in a file of the project (`--data @file`, `--data-binary
@file`). `--json` works. Flags that only change what cURL prints, such as `--silent`, `--compressed` and `-N`,
are ignored.

Tasdiq reports every flag it cannot support in one error: redirects, proxies, cookie jars, client
certificates, uploads, multipart forms, user and password flags, and anything a shell would expand. For
`-b` or `--cookie`, bind the header with `--header-env Cookie=COOKIE_VARIABLE`.

The source is a file, or `-` for stdin. It is never run.

## Network rules

These hold for every agent that Tasdiq calls over HTTP or WebSocket:

- A request with a secret needs HTTPS or `wss://`, except on loopback.
- Tasdiq refuses private and special-use addresses, except loopback. It resolves a name once and uses that
  address.
- Mapped HTTP follows only a few redirects, on the same origin and with the same method. Native HTTP follows
  none.
