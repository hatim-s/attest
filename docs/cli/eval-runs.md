# Evaluation runs

## Copy-paste example

Run one test, persist the immutable run, and write JUnit:

```sh
attest eval run smoke --timeout 60s --junit artifacts/smoke.xml --output json
```

For an event stream suitable for an agent or CI log:

```sh
attest eval run smoke --timeout 60s --output jsonl
```

## Prerequisites

- Run inside a valid Attest project with at least one test, agent, metric, and resolved case.
- Set every environment variable that the selected agents and metrics reference.
- The project-local `.attest` path must be a real folder, and you must be able to write to the
  folder of the JUnit file.

## Expected files

The first evaluation creates `.attest/runs.db` and may use SQLite `-wal` and `-shm` sidecars. The
run stores its immutable snapshot, effective command, case attempts, metric results, and summary.
Attest checks that it can write the JUnit file before it starts any cases.

`--junit artifacts/smoke.xml` atomically writes that JUnit file for every run that recorded a case,
including one that errored, timed out or was cancelled. It replaces an existing file without asking.
The path may be outside the project, and a relative one starts from the current folder. A
`junit_path` in a `--from-json` request starts from the project folder and must stay inside it,
because people share such files. Neither may name `attest.project.json` or anything in `attest/` or
`.attest/`. Active runs temporarily register under `.attest/eval-runs/`; owned registry files are
removed after termination.

## Expected stdout

`--output json` prints one [`attest.cli-result`](../reference/schemas.md#attestcli-result) when
the run ends. Its `result` holds the run and snapshot ids, status, summary, optional baseline and
JUnit fields, and a `verdict` of `pass` or `fail`. A failing verdict is still `ok: true` but exits 1.
A sampled run also lists the cases it picked in `sampled_cases`. The list holds up to 100 cases or
2.5 KiB, and `omitted_sampled_cases` counts the rest.

A run with cases that did not pass has `failing_cases` in its `result`, even when the pass gates pass. A run that executed and then ended
in an error has the same list in `error.details`, next to `run_id`, `status` and `summary`:

```json
{
  "test_id": "smoke",
  "case_id": "refund",
  "verdict": "error",
  "input_excerpt": "What is the refund window?",
  "metrics": [{ "metric_id": "answer", "status": "error", "kind": "skipped_no_output" }],
  "reason": "nonzero_exit: CLI agent exited with code 1 (stderr: KeyError: 'boom')"
}
```

`reason` is one line of at most 300 characters, built from the stored and redacted evidence. The list
holds up to 20 cases or 8 KiB, and `omitted_failing_cases` counts the rest. When scores would push a
case out, the list leaves out `metrics` first. Human output prints the same cases above the final
`Result:` line.

`--output jsonl` emits one `attest.cli-event` document per line with contiguous zero-based
`sequence` values. It begins with `run_started`, emits ordered case starts and observed-order case
completions, then exactly one `run_completed` and exactly one final `result`. A failure before
orchestration is a single `result` event. Each `case_completed` carries the score of every metric and,
when the case did not pass, its `reason`. A case that could not be saved has `recorded: false` and is
excluded from the final summary. If the output pipe closes during progress, Attest cancels the run.
If it closes while writing only terminal output, the exit code still follows the saved result.

## Inspect a run and its cases

```sh
attest list runs
attest show run latest
attest show run latest --cases all --output json
attest show case refund-basic
attest show case refund-basic --test refund --run 01ARZ3NDEKTSV4RRFFQ69G5FAV --output json
```

`list runs` prints each stored run, newest first: its id, status, UTC creation time and the tests it
covered. JSON calls them `run_id`, `status`, `created_at` and `test_ids`. A run that something other
than its cases ended also has a `reason`: `{ "code": "interrupted" }` when its process is gone, or
`hook_failed` with a `message`.

`show run` prints the counts and the cases that did not pass, each with its verdict, scores, reason
and input, in the order the run selected them. JSON adds the duration. The input is one line of the
stored, redacted input, cut at 200 characters: `input_excerpt` in JSON. For a story it is the first
turn that did not pass. `--cases all` includes the passing
cases. The output holds up to 100 cases, and `omitted_cases` counts the rest. A metric that was
skipped because the agent gave no output is left out of the printed scores. JSON lists it with
`"kind": "skipped_no_output"`.

`show case` prints the input, output or error, expected value, stderr excerpt, metrics with their
rationale, failed checks and the stderr of a crashed metric command, and a trace summary. The summary names
up to 20 tools in the order they were called: `tool_calls` in JSON, and `omitted_tool_calls` counts
the rest. For a [story](./tests-and-datasets.md#stories) it
prints every turn in order, with its own input, output and metrics, and names the writer of a
generated turn. It also says where corrections went, and at which turn the story stopped and why. Without `--run` it reads the newest run that has the case. When several tests in that
run have the case id, it exits 2 and lists the test ids to pass to `--test`.

Runs store redacted case definitions, including expected values. Older runs without a stored
definition display a warning.

`latest` is the newest finished run. `show run`, `show case --run`, `report`, `diff` and
`cloud upload` accept it in place of a run id.

## Upload results

Add `--upload` to upload the finished local run to Attest Cloud. Both passing and failing
verdicts upload. Cloud credentials and project identity are checked before the eval starts.
The dashboard URL or upload error goes to stderr; stdout and the eval exit
code stay unchanged. A failure before finalization does not upload. `--upload` cannot be
combined with `--from-json`.

Use `attest cloud upload RUN_ID` to retry an upload without executing the eval again.
See [cloud commands](cloud.md) for session setup, CI credentials, token scope, and bundle contents.

## Cleanup

```sh
rm -f artifacts/smoke.xml .attest/.gitignore .attest/runs.db .attest/runs.db-shm .attest/runs.db-wal
rmdir artifacts .attest/eval-runs .attest 2>/dev/null || true
```

## Select work

Pass one or more test ids, or `--all`; they are mutually exclusive. With no selection, a human TTY
prompts `Test ids (space-separated) or all [all]`. Non-interactive callers receive
`cli_missing_input` instead.

```sh
attest eval run refund safety --output human
attest eval run --all --concurrency 4 --timeout 2m --output json
```

Repeat `--case <case-id>` to select exact case ids. `--case` is a filter, so it matches that id in
every selected test. To run one case of one test, use `attest eval run <test-id> --case <case-id>`. Repeat `--tag <tag>` to require every selected
tag. The resolver freezes selected tests and cases, resource hashes, project hash, configured
order, effective concurrency/timeout/output, and optional Git metadata before execution.
Concurrency and explicit worker counts accept values from 1 to 256, including project and test defaults.
Detecting a dirty work tree needs Git 2.17 or later. With an older Git, the run records it as not dirty.

A run has no built-in deadline. Pass `--timeout` to set one, or set
`defaults.eval_timeout_ms` in the project manifest or a test. The command-line
limit takes precedence. Otherwise, each selected test uses its own limit or
inherits the project limit, and the shortest applicable limit governs the run.
Completed cases remain in the run store if the deadline expires. Agent attempt
timeouts still apply. In a test, `defaults.timeout_ms` controls the attempt.

Press Ctrl+C to cancel an active run and keep its completed cases. A second
Ctrl+C sends SIGKILL to the running agent process groups. SIGTERM, SIGHUP
and closing a piped output stream request normal cancellation. A cancelled
run exits 130.

### Run only the first turn of each story

```sh
attest eval run shipping --case shipping-label --case return-label --first-turn-only --output jsonl
```

`--first-turn-only` grades each selected [story](./tests-and-datasets.md#stories) using its initial
input and expected value. Attest saves the `first` turn, including its metrics and artifacts. Ordinary cases run as usual. Omit the flag to run complete stories.

Use `"first_turn_only": true` in an `eval.run` request passed to `--from-json`. The setting is
saved in the request and included in the snapshot hash, so a complete run of the same cases
has a different hash. In `attest show run <run-id> --output json`, look for
`result.resource.first_turn_only` set to `true` and the single turn in each story.

### Sample and organize cases

```sh
attest eval run support --sample 25
attest eval run support --tag smoke --sample 25 --seed review-42
attest eval run support --folder billing/refunds --dataset historical --sample 25
attest test case add support --input '{"message":"Refund please"}' --folder billing/refunds
```

`--folder` matches a logical case folder and descendants. Folders use slash-separated segments,
without leading/trailing slashes, empty segments, dot segments, or backslashes. They are case
metadata, independent of filesystem paths. JSON/JSONL imports preserve `folder`; CSV mappings
can use `--map folder=category`. Moving a case to another folder preserves its generated id.

`--dataset` selects cases from an attached dataset. Both flags are repeatable. Values within
case-id, folder, and dataset filters match any supplied value; repeated tags require every value.
Different filters intersect, then sampling runs once across the combined population of selected
tests. Dataset attachment tag filters still apply before this population is formed.

`--sample N` selects up to N cases without replacement. If fewer match, all matching cases run.
Zero matches fail before execution. `--seed` requires `--sample`; an omitted seed is generated
and recorded. A seed has at most 200 characters. The versioned `hash-rank-v1` algorithm ranks SHA-256 hashes of the JSON tuple
`[algorithm, seed, test_id, case_id]`, takes the lowest N, and restores configured case order.
The same seed and candidate identities reproduce membership regardless of input enumeration.
Changing the population can change membership; the persisted selected identities are the record
of exactly what ran.

JSON requests use `folders`, `dataset_ids`, and `sample: {"count":25,"seed":"review-42"}`
alongside existing `case_ids` and `tags`. Snapshots, run-start events, and successful results
include `selection` with its counts and the resolved sampling metadata. In events and results,
`available_cases` counts the cases of the selected tests after dataset attachment filters,
`matched_cases` those that passed the other filters, and `selected_cases` those that run. The stored
snapshot calls the first one `total_cases`. Excluded cases
are not skipped executions. A passing subset run describes only its selected cases.

When either run selects a subset of cases or the runs select different tests, baseline comparisons
use shared recorded test/case identities for
verdicts and pass rates. Coverage reports shared, baseline-only, and candidate-only counts;
unmatched cases do not become added/removed regressions. CI gates reject comparisons with no
shared cases. Historical snapshots without selection metadata remain readable.

## Compare two versions of an agent

Register both versions and run them against the same test.

```sh
attest agent add bot --native-command "node ./bot.mjs"
attest agent add bot-v2 --native-command "node ./bot-v2.mjs"
attest eval run smoke --agent bot
attest eval run smoke --agent bot-v2
attest diff <first-run-id> <second-run-id>
```

Use the run ids printed by the two commands. The override applies to every
selected test for that run. The test definitions stay as saved. The run result
and `attest show run <run-id>` identify the agent tested. JSON output lists tested
agents in `agent_ids`, excluding story turn writers. To compare against the
first run while running the second, pass `--baseline <first-run-id>`.
Both comparisons match cases by test id and case id.

## Interactive, non-interactive, and JSON output

Human output prints a stable final line: `Result: PASS|FAIL|ERROR|CANCELLED (exit N)`. Add
`--watch` to print run/case lifecycle progress; `--watch` conflicts with JSON and JSONL output.

`--output json` prints once, after the run ends. `--output jsonl` prints events as cases finish and
always ends with a `result` event, even when the run fails.

For a strict command request:

```json
{
  "schema": "attest.command-request",
  "command": "eval.run",
  "test_ids": ["smoke"],
  "case_ids": ["refund-basic"],
  "concurrency": 2,
  "timeout_ms": 60000
}
```

```sh
attest eval run --from-json ./eval-run.json --output jsonl
```

The request must set exactly one of a non-empty `test_ids` or `all: true`. The output format is not
part of a request, so pass `--output` as for any other command. `watch` is valid only with human
output. Use the optional `agent_id` field to override the agent under test.

## Exit and result semantics

Exit 1 covers both a completed run with verdict `fail` and invalid project data. Check `ok` and
`result.verdict`, not the exit code alone. [Exit codes](../reference/exit-codes.md) lists every
code and the JSONL consistency rules.

### Pass gates

Each test must satisfy every limit in its pass gate. A test without a gate
requires every selected case to pass. An agent error envelope fails its case.
Infrastructure errors still end the run with exit 4.

The result, `show run`, and JUnit include each gate decision, such as
`18 of 20 passed, gate 85% minimum: PASS`. Individual cases retain their
verdicts in JUnit, even when the test meets its gate. Interrupted and errored
runs report gates as `not_evaluated`. JSON gives the configured limits in each
gate result. See [setting a pass gate](./tests-and-datasets.md#set-a-pass-gate).

## Cancel a run

From another process in the same project, address the immutable run id printed by `run_started` or
the JSON result:

```sh
attest eval cancel 01ARZ3NDEKTSV4RRFFQ69G5FAV --output json
attest eval cancel latest
attest eval cancel 01ARZ3NDEKTSV4RRFFQ69G5FAV --force
```

`latest` is the newest run that is still going. Attest reports any interrupted runs it repairs
before reaching a live owner. When no run is active, the result names the newest finished run.

The successful result status is `cancellation_requested`, `already_cancelled`, or
`already_terminal`. If the owner exited while a run was active, `eval cancel` marks
the run failed with reason `interrupted` and returns status `interrupted`. The
next `eval run`, or any command that reads run history, also finalizes runs whose owners
are proven gone. Completed cases stay readable. If a story was in progress, Attest
recovers its finished turns from their saved receipts. Cross-process cancellation
writes a run-scoped request under `.attest/eval-runs`. The active runner
acknowledges the request, cancels its agents, records terminal state, and removes its registration.

For an owner Attest cannot inspect, such as one in another PID namespace, the
command waits a few seconds for acknowledgement. If you have confirmed the
owner is gone, use `attest eval cancel <run-id> --force` to record the interruption.
Attest refuses `--force` when it can prove the owner is live.

The strict request is:

```json
{
  "schema": "attest.command-request",
  "command": "eval.cancel",
  "run_id": "01ARZ3NDEKTSV4RRFFQ69G5FAV"
}
```

Add `"force": true` for what `--force` does.

```sh
attest eval cancel --from-json ./eval-cancel.json --output json
```

Cancellation requires a run id and supports human or JSON output, not JSONL.

## Baselines and artifacts

Compare during execution by passing an existing run id, or `latest`:

```sh
attest eval run smoke --baseline 01ARZ3NDEKTSV4RRFFQ69G5FAA --output json
attest eval run smoke --baseline latest
```

`latest` is the newest completed run of exactly the same tests. Cancelled and failed runs do not
count, because they stopped partway. The result names the run it chose in `baseline_run_id`.

Human output prints the comparison above the `Result:` line:

```text
Compared with 01ARZ3NDEKTSV4RRFFQ69G5FAA: 2 regressed, 1 fixed
  regressed: smoke/refund
  regressed: smoke/returns
```

JSON has it in `result.baseline_comparison`, or in `error.details.baseline_comparison` when the run
ended in an error:

```json
{
  "baseline_run_id": "01ARZ3NDEKTSV4RRFFQ69G5FAA",
  "counts": {
    "added": 0,
    "removed": 0,
    "fixed": 1,
    "regressed": 2,
    "still_passing": 7,
    "still_failing": 0
  },
  "newly_errored_count": 1,
  "regressed_cases": [
    { "test_id": "smoke", "case_id": "refund" },
    { "test_id": "smoke", "case_id": "returns" }
  ],
  "omitted_regressed_cases": 0
}
```

`counts` has the names `attest diff` uses, and a case that passed before and now fails or errors is
`regressed`. `newly_errored_count` counts the cases that error now and did not in the baseline, so a case
can be in both. The list holds up to 20 cases or 1.5 KiB.

The candidate is fully recorded before the stored baseline diff is calculated, and a case that
errored does not prevent the diff. A cancelled run has no diff. For later inspection:

```sh
attest diff 01ARZ3NDEKTSV4RRFFQ69G5FAA 01ARZ3NDEKTSV4RRFFQ69G5FAV --output json
attest report 01ARZ3NDEKTSV4RRFFQ69G5FAV --output-file artifacts/run.html
attest web --no-open --port 0
```

`diff`, `report`, and `web` read the run store of the project, from any of its subfolders. Pass
`--store <path>` to read another store file, which must exist. `web` creates the store of a project
that has none, and nothing outside a project. `report` writes `attest-report-<run-id>.html` into the
current folder unless `--output-file` names another path, and refuses to replace an existing file
unless `--force` is explicit. JUnit replaces an existing file. Both are written to a temporary file
first and then renamed, so a reader never sees half a file.

JUnit marks a failed case with `<failure>` and an errored case with `<error>`, and uses the case
reason as the message. If the file cannot be written, the run exits 4 and the error names the run's
own failure first. A cancelled run still exits 130. A failure before any case is recorded writes nothing, so delete an old report
before a CI run that may stop that early.
`report` snapshots carry the record of the project they read.

## Read surfaces and routes

`attest web` serves one project. `attest web --all` serves every project in the global
registry on the same port, and cannot be combined with `--store`. The default
is port 4412. If it is busy, Attest chooses a free port and prints the address.
If you explicitly requested the busy port, pass `--port 0` to choose a free one. See
[project registry and dashboard](./index.md#project-registry-and-dashboard).

The dashboard and its read API are project scoped. Dashboard routes come after `#` in the address,
as in `http://127.0.0.1:4412/#/projects/<key>`. The local server sends the same path without `#` to
the right page. Dashboard routes:

- `/`: every project. With a single project it opens that project, and in a report the run.
- `/projects/<key>`: the project's evals, then the pass-rate trend and cases per day. `range=14|28`
  sets the days and `eval` picks the eval on the trend.
- `/projects/<key>/runs`: every run of the project.
- `/projects/<key>/runs/<run-id>`: opens the eval run page when the run has one eval, otherwise
  lists its evals.
- `/projects/<key>/evals/<eval>`: opens the eval's Runs tab.
- `/projects/<key>/evals/<eval>/runs`: the Runs tab. `x=run|date` spaces the trend.
- `/projects/<key>/evals/<eval>/cases`: the Test cases tab. `q` searches case ids and
  `filter=all|failing|flaky` picks a chip.
- `/projects/<key>/evals/<eval>/cases/<case-id>`: one case across the eval's runs.
- `/projects/<key>/evals/<eval>/runs/<run-id>`: one run of the eval. `q` searches its case ids
  and `compare=<run-id>` opens the comparison with that run.
- `/projects/<key>/evals/<eval>/runs/<run-id>/cases/<case-id>`: one case in one run.
  For a story, `#turn-<turn-id>` at the end opens one turn and scrolls to it.

The read API mirrors them under `/api/projects` and `/api/projects/<key>/runs`. An unknown key
returns `PROJECT_NOT_FOUND`. A file from `attest report` serves the same routes from its one-run
snapshot without network access.

The page of one case in one run shows the expected value next to the output and marks where they
differ: word by word for two texts, line by line for two JSON values. Key order does not count.
Values with too little in common are not marked, and redacted values are never called the same. A
story shows its turns in order. Turns that did not pass start open, and a list on top links to every
turn. Each turn has its input, output or error, expected value and checks, plus who wrote a
generated input and where any corrections went. Steps and stderr are from the last turn that ran, and
warnings belong to the whole case. Opening a turn puts it in the address. Runs from before Attest saved turns and expected values show the input, output and checks.

On the Test cases tab, Failing means the case failed or errored in the newest run of the window
that has a result for every planned case. Flaky means its result changed and changed back on the
next run. A case that regressed and stayed failing is not flaky. A run
with no row for a case leaves no mark and never counts as a result. Case names, tags and
definitions live in authored files, not in runs, so the tab and the case page show case ids.

The dashboard pages read precomputed per-eval totals, so no page pages through case rows to draw
a chart. An "eval" is a test id; one run can hold slices of several evals. Only a complete slice
(finished run, a result for every planned case) has a pass rate. An errored case has a result and
counts as not passed. A cancelled run is never complete, even when every case was recorded.

| Route                                                          | Answer                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /api/overview`                                            | One entry per registered project: `ready` with its overview, or `error` with an API error code for an unreadable store. |
| `GET /api/projects/<key>/overview`                             | Eval summaries, running run count and last run time.                                                                    |
| `GET /api/projects/<key>/evals`                                | Each eval's newest slice, newest complete slice and whether it is failing. Cursor paged.                                |
| `GET /api/projects/<key>/evals/<eval>/runs`                    | The eval's slices, newest first. Cursor paged; `since` and `until` bound a trend window.                                |
| `GET /api/projects/<key>/evals/<eval>/cases`                   | The eval's newest 10 slices and each case's cell in them (`pass`, `fail`, `error`, `skipped` or absent). Cursor paged.  |
| `GET /api/projects/<key>/evals/<eval>/cases/<case-id>/history` | One case's outcomes, newest first. Cursor paged.                                                                        |
| `GET /api/projects/<key>/activity?from=&to=`                   | Cases per UTC day across evals, for at most 92 days.                                                                    |
| `GET /api/projects/<key>/runs/<run-id>/suites`                 | The run's slice for each eval it ran.                                                                                   |
| `GET /api/projects/<key>/runs/<run-id>/cases?suiteName=`       | The run's case summaries, optionally for one eval.                                                                      |

## Starting and cancelling runs from the dashboard

`attest web` and `attest web --all` can start and cancel eval runs in every project they serve.
The dashboard bootstrap reports `capabilities.control: true`. A report from `attest report`
reports `false` and cannot start anything.

A dashboard run is an ordinary CLI run. The server spawns the CLI that is serving the dashboard,
with the project root as its working directory and an `eval.run` document on stdin:

```sh
attest eval run --project <root> --non-interactive --from-json -
```

The dashboard can select every test or a list of test ids, and can add tags, a concurrency and a
run timeout. Other `attest eval run` options, such as `--baseline` and `--junit`, stay on the
command line. Several runs can be active in one project at once, as from a terminal.

Dashboard runs read secrets from the environment of the `attest web` process: `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, the `VERCEL_*` sandbox credentials and every `from_env` secret reference.
Export them in the shell before you start `attest web`. A variable exported later, in that shell
or another one, does not reach the runs.

Each run gets its own process group. Closing the dashboard tab or stopping `attest web` with
Ctrl+C leaves it running; cancel it from its run page or with `attest eval cancel <run-id>`.
A dashboard run writes its JSONL event stream to an unlinked file in the system temp directory,
which takes disk space until the run exits and does not show up in `ls` or `du`.
Dashboard cancellation goes through the same registry as `attest eval cancel`, so it also cancels
runs started in a terminal.

| Route                                           | Answer                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /api/projects/<key>/tests`                 | `{ "items": [...] }`: each test's id, name, case count and the tags its cases carry.       |
| `POST /api/projects/<key>/runs`                 | `201 { "runId": ... }` once the run is recorded, so the run page can open straight away.   |
| `POST /api/projects/<key>/runs/<run-id>/cancel` | `{ "outcome": ... }`: `cancellation_requested`, `already_cancelled` or `already_terminal`. |
| Either tests or cancel, on a failing project    | `422 PROJECT_UNLOADABLE` with the loader's error document, such as `project_locked`.       |

A start request selects tests and leaves every other field optional:

```json
{ "selection": { "testIds": ["smoke"] }, "tags": ["fast"], "concurrency": 2, "timeoutMs": 120000 }
```

Use `{ "selection": { "all": true } }` to run every test. A POST must send the server's own
`Origin` header; another origin, or none, gets `403 FORBIDDEN`. An API request whose
`Sec-Fetch-Site` header is present and is not `same-origin` or `none` gets the same answer, so
another site cannot make a browser read the API. A top-level link can open the dashboard at `/`. A run that does not start answers
`422 RUN_START_FAILED` with the CLI's error document in `error.details`. A CLI that has not
reported `run_started` after 60 seconds is stopped, SIGTERM first and SIGKILL after 5 seconds.
When the CLI exits or is stopped without an error document, `error.details.details.output` holds
the last lines it printed. A host that cannot run evals answers `501 CONTROL_UNAVAILABLE`.

## Agent-readable contract

In JSONL, check that `sequence` values are contiguous, that exactly one `result` event ends the
stream, and that its `data.exit_code` matches the process exit. Store `run_id` and `snapshot_hash`
as opaque strings. For the general steps, see
[Repair steps for agents](../reference/errors.md#repair-steps-for-agents).
