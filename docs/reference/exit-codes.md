# Exit codes

The exit code is a broad class. The error code or the verdict says exactly what happened.

| Exit | Class                         | Examples                                                                                                               | Try again?                                                          |
| ---: | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
|    0 | Success                       | The command worked. An evaluation passed.                                                                              | Not needed.                                                         |
|    1 | A failed test, or bad data    | An evaluation failed, the project is invalid, a resource does not exist, or a metric fixture did not match.            | Not before you change something.                                    |
|    2 | Wrong input, or not signed in | An unknown option, a missing value, or an expired cloud session.                                                       | Fix the command or sign in.                                         |
|    3 | The project is busy           | Another command changed or locked the project, or an interrupted change needs repair.                                  | Reload the project, or follow the repair. Never delete a live lock. |
|    4 | Something could not be done   | A case could not be graded, an agent or a judge failed, a file could not be written, or the cloud refused the request. | After you fix the cause. Check first what was already done.         |
|  130 | Cancelled                     | Ctrl+C, SIGTERM, SIGHUP, `attest eval cancel`, or an output pipe that closed during a run.                             | If you still need the result.                                       |

Several error codes share an exit code. This lists them:

```sh
attest errors --output json | jq '.result.errors[] | {code, exit_code, retryable}'
```

## An evaluation that failed exits 1

The run finished, so `ok` is `true`. Check `result.verdict` too:

```json
{
  "schema": "attest.cli-result",
  "ok": true,
  "command": "eval.run",
  "project_hash_before": "<sha256>",
  "project_hash_after": "<sha256>",
  "result": {
    "agent_ids": ["bot"],
    "run_id": "<ulid>",
    "snapshot_hash": "<sha256>",
    "status": "completed",
    "summary": {
      "total_cases": 1,
      "passed_cases": 0,
      "failed_cases": 1,
      "error_cases": 0,
      "metric_error_count": 0
    },
    "selection": { "available_cases": 1, "matched_cases": 1, "selected_cases": 1 },
    "failing_cases": [
      {
        "test_id": "smoke",
        "case_id": "refund",
        "verdict": "fail",
        "input_excerpt": "How long does a refund take?",
        "metrics": [
          { "metric_id": "output-equals", "status": "evaluated", "score": 0, "pass": false }
        ],
        "reason": "output-equals failed: expected \"5 days\", got \"3 days\""
      }
    ],
    "omitted_failing_cases": 0,
    "verdict": "fail"
  },
  "warnings": []
}
```

Exit 1 with `ok: false` is an error such as `project_invalid` or `resource_not_found`. Then nothing ran.

## An evaluation with errors exits 4

At least one case could not be graded. `error.details` has the run and the cases that did not pass:

```json
{
  "schema": "attest.cli-result",
  "ok": false,
  "command": "eval.run",
  "error": {
    "code": "run_failed",
    "message": "1 of 3 cases errored.",
    "retryable": true,
    "details": {
      "run_id": "<ulid>",
      "status": "failed",
      "summary": {
        "total_cases": 3,
        "passed_cases": 2,
        "failed_cases": 0,
        "error_cases": 1,
        "metric_error_count": 0
      },
      "failing_cases": [
        {
          "test_id": "smoke",
          "case_id": "refund",
          "verdict": "error",
          "reason": "nonzero_exit: CLI agent exited with code 1 (stderr: KeyError: 'boom')",
          "input_excerpt": "How long does a refund take?",
          "metrics": [
            { "metric_id": "output-equals", "status": "error", "kind": "skipped_no_output" }
          ]
        }
      ],
      "omitted_failing_cases": 0
    }
  }
}
```

`metric_error_count` counts metrics that ran and failed to grade. It leaves out metrics that were skipped
because the agent gave no output.

Without a `run_id` in `error.details`, the run did not start. If the run store is damaged, full, read-only
or from a newer version, the message names the file and says what to do.

## Events

The last line of `--output jsonl` is a `result` event. Its `data.exit_code` is the exit code of the process,
and `data.result` is the document above. Exit 0 always comes with `ok: true` and the verdict `pass`. Exits
2, 3, 4 and 130 always come with `ok: false`.

## In a shell script

Save the output before `set -e` can end the script:

```sh
result_file="$(mktemp)"
status=0
attest eval run smoke --output json > "$result_file" || status=$?
jq '.result.verdict // .error.code' "$result_file"
echo "attest exit code: $status"
```

A pipe returns the exit code of its last command, so `attest eval run smoke --output jsonl | tee run.jsonl`
exits 0 even when the run failed. In Bash and Zsh, run `set -o pipefail` first, or read `data.exit_code`
from the last line.
