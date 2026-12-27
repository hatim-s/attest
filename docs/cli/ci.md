# Run in CI

`attest eval run` exits with a code that fails the job, and `--junit` writes a report that most CI
services can show.

## GitHub Actions

Save this as `.github/workflows/evals.yml` in the repository that has your `attest.project.json`:

```yaml
name: evals

on:
  pull_request:

permissions:
  contents: read

jobs:
  evals:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with:
          repository: hatim-s/attest
          ref: main
          path: attest-source
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.4.x
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Build Attest
        working-directory: attest-source
        run: |
          bun install --frozen-lockfile
          bun run build
          mkdir -p "$RUNNER_TEMP/bin"
          printf '#!/bin/sh\nexec node "%s/packages/cli/dist/cli.js" "$@"\n' "$PWD" > "$RUNNER_TEMP/bin/attest"
          chmod +x "$RUNNER_TEMP/bin/attest"
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
      - name: Check the project
        run: attest project validate
      - name: Run the evaluation
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          status=0
          attest eval run --all --timeout 20m --junit eval-results/junit.xml || status=$?
          if [ "$status" -eq 4 ]; then
            echo "::error::The run could not grade every case. Look at the setup before you look at the answers."
          fi
          exit "$status"
      - name: Keep the report and the runs
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: eval-results
          path: |
            eval-results/junit.xml
            .attest/runs.db
          include-hidden-files: true
          if-no-files-found: warn
```

Before you use it:

- Replace `ref: main` with a commit SHA, so that the job always builds the same version of Attest.
- Install what your agent needs, for example with `npm ci`, before the evaluation.
- List under `env` every variable that your agents and metrics read. Delete `ANTHROPIC_API_KEY` if none
  does. GitHub does not give secrets to pull requests from forks.
- `runs.db` contains the inputs and outputs of the run. Remove it from `path` if the people who can read
  your artifacts should not see them.

On another CI service, run the same commands. Attest never asks a question when its output is not a
terminal.

## What the exit code means

| Exit | The job should                                                                                                                    |
| ---: | --------------------------------------------------------------------------------------------------------------------------------- |
|    0 | Pass. Every test passed.                                                                                                          |
|    1 | Fail. A test failed.                                                                                                              |
|    2 | Fail. The command line is wrong, the project is invalid, or a test does not exist. Nothing ran.                                   |
|    3 | Retry. Another command was changing the project.                                                                                  |
|    4 | Fail, and look at the setup. At least one case could not be graded: a crash, a timeout, a missing key or a service that was down. |
|  130 | Nothing. Someone cancelled the run.                                                                                               |

To allow some failing cases, set a [pass gate](./tests-and-datasets.md#set-a-pass-gate) on the test. It
does not change exit 4.

## Read the result in a script

With `--output json`, the cases that did not pass are in `result.failing_cases` when the run finished
(exit 0 or 1), and in `error.details.failing_cases` when it could not grade every case (exit 4). This
prints them for both:

```sh
status=0
attest eval run --all --output json > result.json || status=$?
jq -r '(.result.failing_cases // .error.details.failing_cases // [])[]
  | "\(.verdict) \(.test_id)/\(.case_id): \(.reason)"' result.json
exit "$status"
```

The list has at most 20 cases. `omitted_failing_cases` next to it says how many more there are, and
`attest show run latest --cases all --output json` has every case.

## The JUnit file

The file has one `<testsuite>` per test and one `<testcase>` per case, named by the case id:

```xml
<testsuites name="01ARZ3NDEKTSV4RRFFQ69G5FAV">
  <testsuite name="faq" tests="3" failures="1" errors="1">
    <testcase name="refund" classname="faq" time="0.17"/>
    <testcase name="shipping" classname="faq" time="0.19"><failure message="output-contains failed: ...">...</failure></testcase>
    <testcase name="hours" classname="faq" time="0.13"><error message="nonzero_exit: CLI agent exited with code 1 (stderr: boom)">...</error></testcase>
  </testsuite>
</testsuites>
```

- `<failure>` is a case that failed. `<error>` is a case that could not be graded.
- When the run ends in an error, times out or is cancelled, the file still has every case that Attest
  recorded. Cases that the run did not finish have an `<error>` that starts with `cancelled:`.
- When the command fails before the first case, for example with an invalid project, Attest writes no file.
  It does not delete an old one either.
- A test that passes its gate can still contain `<failure>` entries. A CI service that reads the file may
  then show failed tests, although the job is green. The gate's result is in the property
  `attest.pass_gate`.

Attest creates missing folders in the path. It replaces an earlier JUnit file. It refuses to replace any
other file, and exits 2 before it runs a case.

## Send results to the dashboard

Add `--upload` to `eval run` to keep the results in a hosted dashboard. It needs `ATTEST_CLOUD_URL` and
`ATTEST_CLOUD_TOKEN`. See [cloud commands](./cloud.md#project-tokens-and-ci).
