# Exit codes

Attest exits with `0`, `1`, `2`, `3`, `4`, or `130`. The exit code is a broad class. The error code
or eval verdict says exactly what happened.

| Exit | Class                                  | Examples                                                                                                                                                                  | Retry rule                                                                 |
| ---: | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
|    0 | Success                                | Mutation/read completed; eval verdict is `pass`; cancellation request accepted.                                                                                           | No retry needed.                                                           |
|    1 | User/project data or evaluated failure | Invalid project, missing resource, output collision, fixture mismatch, trace conversion failure, or eval verdict `fail`.                                                  | Repair data or accept the evaluated failure; do not retry unchanged.       |
|    2 | CLI input or cloud authentication      | `cli_usage`, `cli_missing_input`, expired/revoked cloud authentication.                                                                                                   | Repair the invocation/request or log in again.                             |
|    3 | Local concurrency/recovery             | Project changed, locked, stale-locked, or needs recovery.                                                                                                                 | Reload/wait or follow the explicit recovery path; never steal a live lock. |
|    4 | Infrastructure/internal                | Filesystem write, invocation, metric provider, run store, transaction, initialization, or internal failure, or a stdout that closed before Attest wrote the whole answer. | Verify side effects and repair the boundary before retrying.               |
|  130 | Cancellation                           | SIGINT, SIGTERM, SIGHUP, a closed output pipe during run progress, or an active-run cancellation.                                                                         | Retry only if cancellation is no longer desired.                           |

`project_saved_cleanup_failed` exits with `4` and is not retryable. The change
was saved. Run `attest project validate` in that project to finish cleanup, without repeating
the mutation.

A command that worked exits with `4` when its stdout closed before the whole answer was written, for
example when `head` stops reading a long trace. Nothing is printed on stderr, and saved work stays saved.
A command that already has another exit code keeps it.

## Eval exception at exit 1

A normal evaluated failure is a successful protocol result with a failing verdict:

```json
{
  "schema": "attest.cli-result",
  "ok": true,
  "command": "eval.run",
  "project_hash_before": "<sha256>",
  "project_hash_after": "<same-sha256>",
  "result": {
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
    "verdict": "fail",
    "failing_cases": [
      {
        "test_id": "smoke",
        "case_id": "refund",
        "verdict": "fail",
        "metrics": [{ "metric_id": "answer", "status": "evaluated", "score": 0, "pass": false }],
        "reason": "answer failed: value at $.output did not equal the expected value"
      }
    ],
    "omitted_failing_cases": 0
  },
  "warnings": []
}
```

That document exits 1. Other exit-1 conditions may be `ok: false`, such as `project_invalid`.
Therefore automation must inspect both `ok` and, for successful eval results, `result.verdict`.

## Eval error at exit 4

A run that executed but had a case error, a timeout or a failed write returns a failure envelope. Its
`error.details` identifies the run and lists the cases that did not pass:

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
        "metric_error_count": 1
      },
      "failing_cases": [
        {
          "test_id": "smoke",
          "case_id": "refund",
          "verdict": "error",
          "metrics": [{ "metric_id": "answer", "status": "error", "kind": "skipped_no_output" }],
          "reason": "nonzero_exit: CLI agent exited with code 1 (stderr: KeyError: 'boom')"
        }
      ],
      "omitted_failing_cases": 0
    }
  }
}
```

A failure before the run starts has no `run_id` in `error.details`. A damaged,
newer, full, busy, or read-only run store fails the eval with `run_failed`. The message
names the store and the action to take. Read commands use `project_read_failed`
when they cannot read the store.

`metric_error_count` counts metrics that ran and returned an error. Metrics
skipped because the agent produced no output do not contribute to that count.

## JSON and JSONL

`--output json` prints one [`attest.cli-result`](./schemas.md#attestcli-result).

Eval `--output jsonl` ends with one `attest.cli-event` result line whose data is:

```json
{
  "exit_code": 1,
  "result": {
    "schema": "attest.cli-result",
    "ok": true,
    "command": "eval.run",
    "project_hash_before": "<sha256>",
    "project_hash_after": "<same-sha256>",
    "result": { "verdict": "fail" },
    "warnings": []
  }
}
```

The actual nested eval result includes the full run identity and summary. The final event's
`data.exit_code` equals the process exit. Result consistency is strict:

- exit 0 requires `ok: true` and verdict `pass`;
- exit 1 allows `ok: true` with verdict `fail` or an exit-1 failure envelope;
- exits 2, 3, 4, and 130 require a failure envelope;
- a result-only JSONL stream represents a failure before orchestration and cannot be exit 0 or a
  successful evaluated failure.

## Shell handling

Capture output and exit independently; do not let `set -e` erase the response before inspection:

```sh
result_file=$(mktemp)
if attest eval run smoke --output json >"$result_file"; then
  status=0
else
  status=$?
fi

jq . "$result_file"
printf 'attest exit: %s\n' "$status"
rm -f "$result_file"
```

For JSONL, validate every line and retain the last event:

```sh
attest eval run smoke --output jsonl | tee eval.jsonl
jq -c . eval.jsonl >/dev/null
tail -n 1 eval.jsonl | jq '{event, exit: .data.exit_code, result: .data.result}'
```

In Bash or Zsh, run `set -o pipefail` so a successful consumer does not hide an Attest failure.
If several pipeline commands fail, the pipeline returns the rightmost failure. Capture Attest's
status separately when you need its exact exit code.

## Stable identity within each exit

Multiple error codes intentionally share an exit. Query the installed catalog:

```sh
attest errors --output json | jq '.result.errors[] | {code, exit_code, retryable}'
```

Never build a repair from the exit alone. Exit 3 can mean reload a changed project, wait for a live
lock, or follow the reported repair for an interrupted transaction.

See [Errors](./errors.md) for every stable identity and repair, and [Schemas](./schemas.md) for the
machine envelopes.

Exit `4` also covers cloud rejection, unavailability, and credential persistence failures.
