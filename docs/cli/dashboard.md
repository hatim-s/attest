# Dashboard

```sh
tasdiq web
```

This opens the runs of the project in your browser. Stop the server with Ctrl+C.

| Option           | What it does                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `--no-open`      | Prints the address and opens no browser.                                                                     |
| `--port <port>`  | Uses this port. Without it, Tasdiq uses 4412, or a free port when 4412 is busy. `0` always picks a free one. |
| `--all`          | Serves every registered project. Cannot be combined with `--store`.                                          |
| `--store <path>` | Reads another `runs.db`, such as one from CI.                                                                |

With `--output json`, the command prints one document with the `url` and keeps running.

The server listens only on `127.0.0.1` and has no login. Read
[SECURITY.md](https://github.com/hatim-s/attest/blob/main/SECURITY.md#the-dashboard-has-no-login) before you
use it on a shared machine.

## Appearance

Open the color swatch in the header to choose a palette and typeface. Press `t`
outside an editor to cycle through palettes. The default is Night with Georgia.
Your browser remembers both choices for that address when storage is available.
New HTML reports include the same picker and work offline.

## Every project in one dashboard

```sh
tasdiq project list
tasdiq project register ../another-project
tasdiq web --all
tasdiq project unregister another-project
```

`tasdiq init` adds a project to a registry in `~/.tasdiq/projects.json`, or under `TASDIQ_HOME` when that is
set. Use `project register [directory]` for a project that is not there yet, such as one you cloned.
`--name` sets the name to show. `project unregister` takes the id that `project list` shows, or the
directory. It does not touch the project's files.

If the registry cannot be written, `init` still creates the project, and prints the `project register`
command to run later.

## Start and cancel runs

The dashboard can run every test or the tests you pick, with tags, a concurrency and a time limit. It
starts the same `tasdiq eval run` that you use in a terminal, so the results are the same.

- These runs read secrets from the environment of `tasdiq web`. Export `ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY` and the variables your agents need before you start it.
- A run goes on when you close the page or stop `tasdiq web`. Cancel it on its page, or with
  `tasdiq eval cancel <run-id>`. The page can also cancel runs that you started in a terminal.
- A file from `tasdiq report` shows the same pages for one run. It cannot start anything.

## What the pages show

The dashboard calls a test an "eval". The page of one case shows the expected value next to the output and
marks where they differ. A story shows its turns in order. Turns that did not pass start open.

- Only a finished run with a result for every planned case has a pass rate. A case that could not be graded
  counts as not passed.
- "Failing" means that the case failed or errored in the newest complete run.
- "Flaky" means that the result changed and changed back on the next run.

## Addresses

Page addresses come after `#`, as in `http://127.0.0.1:4412/#/projects/<key>`. `tasdiq project list` shows
each key.

| Address                                                         | Page                                                                   |
| --------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `/`                                                             | Every project, or the only one.                                        |
| `/projects/<key>`                                               | The tests of a project, with trends. `range=14` or `28` sets the days. |
| `/projects/<key>/runs`                                          | Every run.                                                             |
| `/projects/<key>/runs/<run-id>`                                 | One run.                                                               |
| `/projects/<key>/evals/<test-id>/runs`                          | The runs of one test.                                                  |
| `/projects/<key>/evals/<test-id>/cases`                         | Its cases. `q` searches, `filter=all`, `failing` or `flaky` selects.   |
| `/projects/<key>/evals/<test-id>/cases/<case-id>`               | One case in every run.                                                 |
| `/projects/<key>/evals/<test-id>/runs/<run-id>`                 | One test in one run. `compare=<run-id>` compares two.                  |
| `/projects/<key>/evals/<test-id>/runs/<run-id>/cases/<case-id>` | One case in one run. `#turn-<turn-id>` opens one turn.                 |

## HTTP API

The dashboard uses this API. In it, `suite` and `eval` both mean a test. Lists have cursors for more pages.

| Route                                                          | Answer                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /api/overview`                                            | One entry per registered project: `ready` with its overview, or `error` with an API error code for an unreadable store. |
| `GET /api/projects/<key>/overview`                             | Eval summaries, running run count and last run time.                                                                    |
| `GET /api/projects/<key>/evals`                                | Each eval's newest run, newest complete run and whether it is failing. Cursor paged.                                    |
| `GET /api/projects/<key>/evals/<eval>/runs`                    | The runs of the test, newest first. Cursor paged; `since` and `until` bound a trend window.                             |
| `GET /api/projects/<key>/evals/<eval>/cases`                   | The test's newest 10 runs and each case's cell in them (`pass`, `fail`, `error`, `skipped` or absent). Cursor paged.    |
| `GET /api/projects/<key>/evals/<eval>/cases/<case-id>/history` | One case's outcomes, newest first. Cursor paged.                                                                        |
| `GET /api/projects/<key>/activity?from=&to=`                   | Cases per UTC day, for at most 92 days. Both are UTC times such as `2026-12-01T00:00:00.000Z`.                          |
| `GET /api/projects/<key>/runs/<run-id>/suites`                 | The totals of the run for each test.                                                                                    |
| `GET /api/projects/<key>/runs/<run-id>/cases?suiteName=`       | The run's case summaries, optionally for one test.                                                                      |
| `GET /api/projects/<key>/tests`                                | Each test's id, name, case count and tags.                                                                              |
| `POST /api/projects/<key>/runs`                                | Starts a run. `201 { "runId": ... }` once the run is recorded.                                                          |
| `POST /api/projects/<key>/runs/<run-id>/cancel`                | `{ "outcome": ... }`: `cancellation_requested`, `already_cancelled` or `already_terminal`.                              |

The body of a start request needs only `selection`:

```json
{ "selection": { "testIds": ["faq"] }, "tags": ["smoke"], "concurrency": 2, "timeoutMs": 120000 }
```

`{ "selection": { "all": true } }` runs every test. A `POST` must have the server's own `Origin` header, or it
gets `403 FORBIDDEN`, so another website cannot start a run through your browser. Other errors:

| Status and code           | Meaning                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `404 PROJECT_NOT_FOUND`   | No project has this key.                                                                     |
| `422 PROJECT_UNLOADABLE`  | The project has an error, or another command holds its lock. The error document is included. |
| `422 RUN_START_FAILED`    | The run did not start within 60 seconds, or failed first. See `error.details`.               |
| `501 CONTROL_UNAVAILABLE` | This server cannot run evals.                                                                |
