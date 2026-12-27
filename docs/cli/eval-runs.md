# Run an evaluation

```sh
attest eval run faq
attest eval run faq refunds
attest eval run --all
```

`eval run` calls the agent once per case, or once per turn of a story, grades every output, and saves the
run in `.attest/runs.db`. It exits 0 when every test passes. You need a [test](./tests-and-datasets.md)
first. Set the environment variables that your agents and metrics name.

## Choose cases

| Option              | Runs                                                                    |
| ------------------- | ----------------------------------------------------------------------- |
| `--case <id>`       | This case, in every selected test. Repeat it for more cases.            |
| `--tag <tag>`       | Cases that have the tag. When repeated, a case needs all of them.       |
| `--folder <folder>` | Cases in the folder and the folders below it. Repeatable.               |
| `--dataset <id>`    | Cases from an attached dataset. Repeatable.                             |
| `--sample <n>`      | At most `n` of the cases that are left, chosen at random.               |
| `--seed <text>`     | With `--sample`: the same seed and the same cases give the same sample. |
| `--first-turn-only` | Only the first turn of each story.                                      |

Different filters combine, so a case must match all of them. A selection without any case fails before
anything runs. To run the same sample again, see
[compare on the same sample](./compare-runs.md#compare-on-the-same-sample).

## Set limits

| Option                 | Default | Meaning                                                                               |
| ---------------------- | ------- | ------------------------------------------------------------------------------------- |
| `--concurrency <n>`    | 4       | Cases at the same time, up to 256. The project and each test can set another default. |
| `--timeout <duration>` | none    | A limit for the whole run, such as `10m`. Finished cases are kept when it passes.     |

The limit for one call to the agent is a setting of [the agent](./agents.md#the-agent-file) or
[the test](./tests-and-datasets.md#set-limits-for-one-test).

A run also makes up to 4 judge and HTTP metric requests per case at once. With concurrency 4, that is up
to 16 requests to a provider. Attest does not retry a rate-limited judge. The case ends in an error, so
lower `--concurrency` when that happens.

## Other options

| Option                | What it does                                                                           |
| --------------------- | -------------------------------------------------------------------------------------- |
| `--agent <id>`        | Tests [another agent](./compare-runs.md#compare-two-versions-of-an-agent) in this run. |
| `--baseline <run-id>` | [Compares](./compare-runs.md) with an earlier run. `latest` works too.                 |
| `--junit <path>`      | Writes a [JUnit file](./ci.md#the-junit-file).                                         |
| `--upload`            | [Uploads the run](./cloud.md#upload-local-results) when it is finished.                |
| `--watch`             | Prints progress. For human output only.                                                |
| `--output json`       | Prints one JSON document at the end.                                                   |
| `--output jsonl`      | Prints one event per line while the run goes on.                                       |
| `--from-json <path>`  | Reads the whole request from a file or stdin.                                          |

## The result

| Exit | Meaning                                                                                             |
| ---: | --------------------------------------------------------------------------------------------------- |
|    0 | Every test passed.                                                                                  |
|    1 | The run finished and a test failed. Also: the project is invalid, or a test or case does not exist. |
|    2 | A wrong option, or a missing value.                                                                 |
|    3 | Another command is changing the project.                                                            |
|    4 | At least one case could not be graded, or Attest could not save the run.                            |
|  130 | The run was cancelled.                                                                              |

With `--output json`, `ok: true` means that the run finished. Then `result.verdict` is `pass` or `fail`,
and `result.run_id` names the run. With exit 4, `ok` is `false`, and `error.details` has the `run_id`, the
`summary` and the cases. Both list the cases that did not pass in `failing_cases`, each with a one-line
`reason`. [Exit codes](../reference/exit-codes.md) shows complete documents.

`failing_cases` leaves out passing cases, and is cut at 20 cases or 8 KiB. `omitted_failing_cases` counts
the rest. To get every score:

```sh
attest show run latest --cases all --output json
```

This returns up to 100 cases in `result.resource.cases`, each with a `metrics` list of `metric_id`, `score`
and `pass`.

### Pass gates

A test passes when every selected case passes, or when it stays within its
[pass gate](./tests-and-datasets.md#set-a-pass-gate). The output shows each decision:

```text
faq: 18 of 20 passed, gate 85% minimum: PASS
```

When a case could not be graded or the run was cancelled, the gate is `not evaluated`.

### Events

`--output jsonl` prints `run_started`, then `case_started` and `case_completed` for each case, then
`run_completed` and `result`. `case_completed` has the scores and the reason. The last line is always
`result`. Its `data.exit_code` is the exit code, and `data.result` is the document that `--output json`
would print. A command that fails before the run starts prints only the `result` line.

`--output jsonl` works only on `eval run`, and must come after `eval run`.

## Stop a run

Press Ctrl+C. Finished cases are kept, and the command exits 130. A second Ctrl+C kills the agent
processes. From another terminal:

```sh
attest eval cancel latest
attest eval cancel 01ARZ3NDEKTSV4RRFFQ69G5FAV
```

Here `latest` is the newest run that is still going. If the process that owned a run is gone, the command
marks the run failed with the reason `interrupted`. When Attest cannot check that process, for example in
another container, and you know that it is gone, add `--force`.

## Send a request as JSON

```json
{
  "schema": "attest.command-request",
  "command": "eval.run",
  "test_ids": ["faq"],
  "tags": ["smoke"],
  "sample": { "count": 25, "seed": "review-42" },
  "timeout_ms": 600000
}
```

```sh
attest eval run --from-json ./eval-run.json --output json
```

Use `"all": true` instead of `test_ids` to run every test. `attest schema print eval-run-request` lists
every field. Pass `--output` as a flag. It is not part of the request, and `--upload` cannot be combined
with `--from-json`.

Next: [read a failure](./read-a-failure.md).
