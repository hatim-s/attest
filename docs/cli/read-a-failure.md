# Read a failure

Start with the run, then open one case:

```sh
tasdiq show run latest
tasdiq show case shipping
```

`show run` lists the cases that did not pass, each with its reason. `show case` prints everything about
one case: the input, the output, the expected value, each check, the error, the agent's stderr and the
tools it called. Without `--run <run-id>` it reads the newest run that has the case. When several tests
have a case with this id, add `--test <test-id>`.

## Fail or error?

|           | `FAIL`                                                  | `ERROR`                                              |
| --------- | ------------------------------------------------------- | ---------------------------------------------------- |
| Meaning   | The agent answered, and the answer was not good enough. | The case could not be graded.                        |
| Exit code | 1                                                       | 4                                                    |
| Look at   | The output, the expected value and the failed check.    | The error and the stderr excerpt.                    |
| Usual fix | The agent, the expected value or the metric.            | The connection, a missing key, a timeout or a crash. |

An agent that replies with `error` in the native envelope is a `FAIL`: it understood the case and said
that it could not answer. A metric that crashes or cannot reach its model is an `ERROR`, even when the
agent's answer was fine.

## Common reasons

| The reason starts with                                           | What happened                                                                   | What to do                                                                                                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `<metric> failed:`                                               | A check did not hold. The text says what was expected.                          | Fix the agent. If the answer is right, fix `expected`, or use `output-contains` instead of `output-equals`.                     |
| `<metric> failed: case has no value at $.expected`               | The case has no `expected`.                                                     | Add it, or attach a metric that does not need it.                                                                               |
| `nonzero_exit:`                                                  | The command crashed.                                                            | Read the stderr in the reason. A variable is often missing: pass it with [`--env`](./agents.md#variables-secrets-and-settings). |
| `missing_credentials:` or `<metric> error: missing_credentials:` | A variable, secret file or provider key is not set. The text names it.          | Set it where you run Tasdiq. In CI, add it to the job.                                                                          |
| `timeout:`                                                       | The agent took longer than 60 seconds, or than your limit.                      | Raise [`--timeout`](./agents.md#the-agent-file) on the agent.                                                                   |
| `invalid_envelope:`                                              | The output was not a valid reply.                                               | Send logs to stderr. If the agent prints plain text, add it with `--stdout text`.                                               |
| `spawn_failed:`                                                  | The command or its script was not found.                                        | Check the path. See [where a command runs](./agents.md#where-a-command-runs).                                                   |
| `http_status:` or `network:`                                     | The endpoint refused the request or did not answer.                             | Check the URL, the credentials and the server.                                                                                  |
| `<metric> error: judge_provider_error:`                          | The model did not grade the case, for example because a rate limit was reached. | Read the reason. For a rate limit, lower `--concurrency`.                                                                       |
| `<metric> error: exec_nonzero_exit:`                             | Your metric script crashed.                                                     | Try it alone with [`tasdiq metric test`](./metrics.md#try-a-metric-without-an-agent).                                           |
| `cancelled:`                                                     | The run ended first.                                                            | Raise `tasdiq eval run --timeout`, or run it again.                                                                             |

[Agent transport failures](../reference/errors.md#agent-transport-failures) has the complete list.

## Fix it and check

Call the agent alone with the same input, then run only that case:

```sh
tasdiq agent test text-bot --input 'Where do you ship?'
tasdiq eval run faq --case shipping
```

When it passes, run the whole test and [compare it with the last run](./compare-runs.md), so that you see
what else changed.

## For a coding agent

```sh
tasdiq show run latest --output json
tasdiq show case shipping --output json
```

The first returns `result.resource.cases` with `test_id`, `case_id`, `verdict`, `reason` and
`input_excerpt`. The second returns `result.resource` with `input`, `expected`, `output` or `error`, and
`metrics` with their `score`, `rationale` and failed checks. Print the exact shapes with
`tasdiq schema print run-detail --output json`.
