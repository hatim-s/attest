# Compare runs

Tasdiq matches the cases of two runs by test id and case id, and says which ones changed.

## Compare with the last run

```sh
tasdiq eval run faq --baseline latest
```

```text
Compared with 01ARZ3NDEKTSV4RRFFQ69G5FAV: 2 regressed, 1 fixed
  regressed: faq/refund
  regressed: faq/shipping
```

`latest` is the newest completed run of exactly the same tests. Runs that were cancelled, or in which a
case could not be graded, do not count. You can pass a run id instead. `tasdiq list runs` shows them.

A regression alone does not change the exit code. The run fails when a test fails.

With `--output json`, the comparison is in `result.baseline_comparison`, or in
`error.details.baseline_comparison` when the run exits 4. Both have `counts`, `newly_errored_count` and
`regressed_cases`, a list of up to 20 cases.

## Compare any two runs

```sh
tasdiq diff <baseline-run-id> <candidate-run-id>
tasdiq diff <baseline-run-id> latest --output json
```

```text
Diff 01ARZ3NDEKTSV4RRFFQ69G5FAV → 01BX5ZZKBKACTAV9WEVGEMMVRZ: 2 regressed, 1 fixed
  regressed: faq/refund
  regressed: faq/shipping
  fixed: faq/hours
  pass rate: 66.7% → 33.3%
  added: 0
  removed: 0
  flaky suspects: 0
```

The JSON lists every case with its old and new verdict and the score of each metric:

| `kind`                           | Baseline                | Candidate               |
| -------------------------------- | ----------------------- | ----------------------- |
| `regressed`                      | pass                    | fail or error           |
| `fixed`                          | fail or error           | pass                    |
| `still_passing`, `still_failing` | the same                | the same                |
| `added`, `removed`               | only in one of the runs | only in one of the runs |

To print only the cases that changed, one per line:

```sh
tasdiq diff <baseline-run-id> latest --output json |
  jq -r '.result.cases[] | select(.kind == "regressed" or .kind == "fixed") | "\(.kind) \(.test_id)/\(.case_id)"'
```

`diff` exits 0 also when cases regressed. If the runs selected different cases, Tasdiq compares the ones
they share and counts the others. Comparing a run with itself is an error.

## Compare two versions of an agent

Add the new version as a second agent, and run the same test with both:

```sh
tasdiq agent add bot-v2 --stdout text --argv-json '["node","bot-v2.mjs","{{input}}"]'
tasdiq eval run faq
tasdiq eval run faq --agent bot-v2 --baseline latest
```

`--agent` replaces the agent for this run only. The test still points to the old one. If you keep the new
version, move the test to it and remove the old agent:

```sh
tasdiq test edit faq --agent bot-v2
tasdiq agent remove bot
```

If you do not, `tasdiq agent remove bot-v2` is enough. The stored runs stay in both cases.

If you only edit the agent's code, you do not need a second agent. Run the test before and after the
change, with `--baseline latest` the second time.

## Compare on the same sample

`--sample` alone picks other cases each time, so two such runs share few cases. Give both runs the same
seed:

```sh
tasdiq eval run faq --sample 25 --seed review-42
tasdiq eval run faq --sample 25 --seed review-42 --baseline latest
```

Both runs use the same 25 cases, as long as the cases of the test stay the same. `sampled_cases` in the
JSON result lists them. If you leave out the seed, Tasdiq makes one. `tasdiq show run <run-id>`
prints it, and `tasdiq eval run --output json` returns it in `result.selection.sample.seed`.

## Share a run

```sh
tasdiq report latest --output-file report.html
```

The report is one HTML file that needs no server. Without `--output-file`, it is
`tasdiq-report-<run-id>.html` in the current folder. `--force` replaces an existing file. A report has the
inputs and outputs of the run, so read it before you send it.

`tasdiq web` opens the [dashboard](./dashboard.md), which shows two runs side by side and the history of a
case.

`diff`, `report` and `web` also take `--store <path>`, to read a `runs.db` from somewhere else, such as a
CI artifact.

Next: [run in CI](./ci.md).
