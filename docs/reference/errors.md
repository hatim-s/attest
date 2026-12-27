# Error reference

Branch on the error `code`. The `message` describes one occurrence and can change between
versions. Read the installed registry when automating repairs:

```sh
attest errors --output json
```

The command succeeds with one `attest.cli-result`; `result.schema` is
`attest.cli-errors`, and `result.errors` contains `code`, `meaning`, `likely_causes`,
`retryable`, `exit_code`, and one or more `repairs`.

## Catalog

| Code                           | Exit | Retryable | Meaning and likely cause                                                                                                                                                        | Repair                                                                                                                                      |
| ------------------------------ | ---: | :-------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancelled`                    |  130 |    yes    | The command was cancelled because the caller sent SIGINT or SIGTERM.                                                                                                            | Retry when cancellation is no longer required.                                                                                              |
| `cli_missing_input`            |    2 |    no     | A non-interactive command omitted a required flag or request field.                                                                                                             | Run `attest help <command> --output json` and supply every required value.                                                                  |
| `cli_usage`                    |    2 |    no     | The command grammar, argument, option, option value, or strict request is invalid.                                                                                              | Run `attest help --output json` and use a registered path and valid option combination.                                                     |
| `cloud_auth_required`          |    2 |    no     | Cloud session expired or was revoked.                                                                                                                                           | Run `attest cloud login --url <cloud-origin>`.                                                                                              |
| `cloud_credentials_invalid`    |    2 |    no     | Cloud URL/token environment credentials are incomplete or malformed.                                                                                                            | Set both `ATTEST_CLOUD_URL` and `ATTEST_CLOUD_TOKEN`, or unset both.                                                                        |
| `upload_too_large`             |    4 |    no     | Run bundle exceeds 16 MiB.                                                                                                                                                      | Upload a smaller run.                                                                                                                       |
| `web_port_in_use`              |    4 |    yes    | The requested dashboard port is already in use.                                                                                                                                 | Pass `--port 0` to choose a free port.                                                                                                      |
| `run_not_finished`             |    4 |    no     | A running bundle was rejected.                                                                                                                                                  | Wait for finalization.                                                                                                                      |
| `run_conflict`                 |    4 |    no     | The run ID already has different uploaded content.                                                                                                                              | Upload a distinct run.                                                                                                                      |
| `token_scope`                  |    4 |    no     | The token cannot perform this operation.                                                                                                                                        | Use a saved device session for token management.                                                                                            |
| `execution_unavailable`        |    4 |    no     | This deployment has no cloud execution.                                                                                                                                         | Run locally and use `cloud upload`.                                                                                                         |
| `invalid_bundle`               |    4 |    no     | Bundle integrity or records are invalid.                                                                                                                                        | Check the local store and upgrade the CLI.                                                                                                  |
| `cloud_credentials_failed`     |    4 |    yes    | Private credentials could not be saved.                                                                                                                                         | Check permissions for the `cloud` directory under `ATTEST_HOME` (default `~/.attest`).                                                      |
| `cloud_request_failed`         |    4 |    no     | Cloud rejected the request.                                                                                                                                                     | Inspect `remote_code` and correct the request.                                                                                              |
| `cloud_unavailable`            |    4 |    yes    | Cloud endpoint or network is unavailable.                                                                                                                                       | Reconnect with the last event cursor after restoring connectivity.                                                                          |
| `init_conflict`                |    1 |    no     | Project initialization would replace an existing generated path.                                                                                                                | Choose an empty directory or explicitly allow replacement where the command supports it.                                                    |
| `init_failed`                  |    4 |    yes    | Initialization could not write because the target is unavailable or unwritable.                                                                                                 | Check directory permissions and free space, then retry.                                                                                     |
| `internal_error`               |    4 |    no     | An unexpected implementation or dependency failure escaped classification.                                                                                                      | Retry with the latest Attest version and report the stable error details.                                                                   |
| `invocation_failed`            |    4 |    yes    | An agent process or transport did not produce a valid response.                                                                                                                 | Run `attest agent test <agent-id>` and repair the reported transport failure.                                                               |
| `metric_fixture_mismatch`      |    1 |    no     | Metric behavior and the fixture's `expected_pass` disagree.                                                                                                                     | Inspect metric evidence and correct either the metric or fixture expectation.                                                               |
| `metric_infrastructure_failed` |    4 |    yes    | A judge provider, executable metric, or HTTP metric was unavailable.                                                                                                            | Run `attest metric test <metric-id> --fixture <path>` and repair the boundary.                                                              |
| `output_exists`                |    1 |    no     | An artifact command refuses to replace an existing output.                                                                                                                      | Choose another path or pass the command's explicit replacement flag.                                                                        |
| `output_write_failed`          |    4 |    yes    | The destination is unavailable, full, unsafe, or unwritable.                                                                                                                    | Check the path, permissions, and free space.                                                                                                |
| `project_changed`              |    3 |    yes    | Another process published a project transaction after the caller read it.                                                                                                       | Reload the project hash, rebuild and preview the request, then retry.                                                                       |
| `project_invalid`              |    1 |    no     | Authored schemas, paths, hashes, imports, ids, or cross-references are invalid.                                                                                                 | Fix every source-addressed diagnostic before rerunning.                                                                                     |
| `project_lock_stale`           |    3 |    no     | A dead local process left a lock this command could not reclaim.                                                                                                                | Check write access and run `attest project validate` to recover.                                                                            |
| `project_locked`               |    3 |    yes    | Another live process owns the mutation lock, or lock safety cannot be established.                                                                                              | Wait for the owner; never remove a live or unclassified lock.                                                                               |
| `project_not_found`            |    1 |    no     | No project manifest was found within discovery boundaries.                                                                                                                      | Run inside a project or pass the correct `--project <path>`.                                                                                |
| `project_read_failed`          |    1 |    no     | A project file is missing, unreadable, or changed during loading.                                                                                                               | Restore the reported path and verify permissions.                                                                                           |
| `project_recovery_required`    |    3 |    no     | An interrupted transaction diverged and cannot be recovered automatically.                                                                                                      | Preserve its journal and reconcile every reported path before retrying.                                                                     |
| `project_saved_cleanup_failed` |    4 |    no     | The project change was saved, but transaction completion or cleanup failed.                                                                                                     | Run `attest project validate` to finish cleanup. Do not repeat the mutation.                                                                |
| `project_transaction_failed`   |    4 |    yes    | The filesystem failed while publishing a project transaction.                                                                                                                   | Verify rollback, permissions, and free space before retrying.                                                                               |
| `registry_invalid`             |    1 |    no     | The project registry is malformed or unsafe: `projects.json` is not a registry file, grants access to other users, or it or a directory below `ATTEST_HOME` is a symbolic link. | Fix or delete the registry file, then run `attest project register <dir>` again.                                                            |
| `registry_write_failed`        |    4 |    yes    | The project registry could not be saved: its directory is not writable, a parent is a symbolic link, or another command held `projects.json.lock` for ten seconds.              | Check permissions for `ATTEST_HOME` (default `~/.attest`), delete a lock no running command owns, then run `attest project register <dir>`. |
| `resource_not_found`           |    1 |    no     | A requested project resource, schema, or local run does not exist.                                                                                                              | List the relevant collection and retry with an available id.                                                                                |
| `run_failed`                   |    4 |    yes    | Eval orchestration, cancellation registry, event validation, or the run store failed.                                                                                           | Repair the reported run boundary and retry.                                                                                                 |
| `trace_convert_failed`         |    1 |    no     | OTLP input is malformed, ambiguous, or lacks the selected trace.                                                                                                                | Validate the input and pass `--trace-id` for a multi-trace export.                                                                          |

For `content_hash_mismatch` after a hand edit, preview recovery with
`attest project sync --dry-run`. Apply the reviewed changes with `attest project sync --yes`.

## Failure details

The failure envelope is described in [Schemas](./schemas.md#attestcli-result). Import failures
put every invalid row in `details.diagnostics`, with its physical line or row and mapping address.
Reference blockers can include the exact detach commands to run. Read every diagnostic, and never
echo source values the error left out.

Human output writes the code and message to stderr, followed by the path, diagnostics, and hint
when available. For a failed connection test it includes any available redacted agent stderr and
response excerpt. JSON output also includes `retryable`, the invocation code, and the attempt
evidence. Commander renders malformed arguments as usage text. Check a command with
`attest help <command> --output json` before calling it.

## Agent transport failures

When an agent call fails, `attest agent test --output json` returns `invocation_failed` (exit 4).
`details.invocation_code` names the cause:

| `invocation_code`      | Cause                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `spawn_failed`         | The process or sandbox could not start, or a native script was missing.                               |
| `nonzero_exit`         | The process exited with a non-zero code.                                                              |
| `timeout`              | An idle or attempt deadline passed.                                                                   |
| `output_cap_exceeded`  | stdout, a response body, an event or artifacts exceeded a limit.                                      |
| `network`              | Transport or response-body I/O failed.                                                                |
| `missing_credentials`  | The model provider's credentials are unavailable.                                                     |
| `invalid_model`        | The model identifier or provider is invalid.                                                          |
| `provider_error`       | The model provider or its SDK could not complete the request.                                         |
| `http_status`          | The endpoint returned a status the transport treats as failure.                                       |
| `invalid_envelope`     | The output was not a valid envelope, event, or JSONL line.                                            |
| `input_mapping_failed` | The agent definition reads an input field that this input does not have, or puts an object into text. |

An eval case can also end with these two codes. Neither says anything about the agent's output:

| Code                 | Cause                                                                       |
| -------------------- | --------------------------------------------------------------------------- |
| `cancelled`          | The run ended before the case finished, or before it started.               |
| `case_runner_failed` | Attest could not run the case, or an earlier case left its worker unusable. |

A run fails with `run_failed` when a case errors. It reports `retryable: false` when every errored
case ended in `input_mapping_failed`, `missing_credentials` or `invalid_model`, because the same run
would end the same way. Its hint names the command that shows the first of these cases, and
`details.junit_path` is there when the run wrote its JUnit file.

A missing executable or known missing script reports `retryable: false`. Other `spawn_failed`
errors use the catalog default. This field describes the command-level guidance. Automatic
attempt retries also depend on the transport and whether it is safe to send the request again.

If a process returns a valid response and Attest only fails to confirm descendant cleanup, the
response is kept and the attempt is left complete. A failed exit, timeout, or invalid response
still fails. A probe warning appears in human output and in `result.warnings` in JSON. Eval case
warnings are stored with the case evidence.

| Warning code                    | Meaning                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `process_cleanup_unconfirmed`   | Attest could not verify that the process tree stopped. The message lists any known surviving process IDs. |
| `transport_cleanup_unconfirmed` | Attest kept the response. A connection, sandbox, or temporary directory may remain.                       |
| `output_truncated`              | Attest kept the output received before the provider reached its token limit.                              |
| `process_observer_missing`      | Attest could not find `ps` on `PATH`. An eval run prints the warning once.                                |
| `unmapped_input`                | The connection test sent a request with no mapping from the supplied case input.                          |
| `dropped_artifacts`             | The mapped HTTP response included artifacts that Attest could not preserve.                               |
| `invalid_trace`                 | The response trace was dropped. Attest expects an `attest.trace` document in this field.                  |

Ctrl-C or SIGTERM returns the top-level `cancelled` error with exit 130. List the installed
grammar and catalog with `attest help agent add --output json` and `attest errors --output json`.

## Repair steps for agents

1. Read `attest help <command> --output json`. Treat `usage`, `arguments`, `options`, `conflicts`,
   `implies`, `choices`, `request_schema`, and `examples` as data.
2. Use one input route per call: flags and arguments, or `--from-json`.
3. Preview a mutation with `--dry-run`, then pass its project hash to `--if-project-hash` on the
   write.
4. Parse stdout for the selected output mode. For JSONL, read the final `result` event.
5. Branch on `error.code` and the process exit. Do not match `message` text.
6. If `details.diagnostics` exists, fix every entry before retrying.
7. `retryable` means a retry can succeed once the condition is fixed or has passed. It is not an
   instruction to retry now.
8. For `project_changed`, reload the project and rebuild the request. Never replay a stale request.
9. For `project_locked`, wait for the active owner. For `project_lock_stale`, check write
   access and run `attest project validate`. Follow the reported repair for
   `project_recovery_required`.
10. After an infrastructure exit, check whether a side effect completed before retrying a
    non-idempotent operation.

## Common repairs

```sh
# Discover an exact command contract.
attest help test dataset import --output json

# Validate all authored resources and cross-references.
attest project validate --output json

# Retrieve the current optimistic-concurrency hash.
attest project show --output json

# Probe an agent transport separately from an eval.
attest agent test support --input '"ping"' --output json

# Test a metric independently.
attest metric test exact --fixture ./fixture.json --output json

# Inspect the current installed error registry.
attest errors --output json
```

See [Exit codes](./exit-codes.md) for process-level classification,
[Schemas](./schemas.md) for the response contracts, and [File layout](./file-layout.md) before any
manual recovery.

For a generated story turn, the recorded invocation code describes the writer failure. Agent
writers keep their transport error code. An error envelope, a malformed prompt or a blank
string uses `invalid_envelope`. Model writers report `missing_credentials`, `invalid_model`,
`provider_error`, `timeout`, or `cancelled` as appropriate.
Look at the turn's `ended_by: "writer_error"` to identify a writer failure. Other stories continue
and the run exits 4.

A story turn that a case hook broke has `ended_by: "hook_error"` and the code `case_runner_failed`,
or `cancelled` when the run was ending. Its message names the hook. After `before_case`, the turn has
no output. After `after_agent` or `after_evaluation`, it keeps the output and any finished metrics.
