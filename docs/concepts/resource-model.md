# Resource model

A project has four kinds of resources, and a store of runs. You write the resources. Attest writes the runs.

| Resource | File                         | What it holds                                                            |
| -------- | ---------------------------- | ------------------------------------------------------------------------ |
| Agent    | `attest/agents/<id>.json`    | How to reach one agent: transport, timeouts and retries.                 |
| Test     | `attest/tests/<id>.json`     | One agent, its direct cases, attached datasets, metrics and a pass gate. |
| Metric   | `attest/metrics/<id>.json`   | One way to grade: an assertion, a judge, a command or an HTTP service.   |
| Dataset  | `attest/datasets/<id>.jsonl` | Cases that several tests share, with a `.meta.json` file next to it.     |

`attest.project.json` is the manifest. It has the project's id, name and defaults, and the path and hash of
every resource file.

## References

Resources point to each other by id, never by path. A test has one `agent_id`, a list of `metric_id`s and a
list of `dataset_id`s. Renaming a resource updates every reference in the same change, and removing one that
is still in use fails.

An id has lower-case letters, digits and `-`, and at most 200 characters. It is unique within its kind.

## Changes are all or nothing

A command that changes the project locks it, checks the result and then writes every file, with the manifest
last. If a check fails, nothing changes. Preview any change with
[`--dry-run`](../cli/index.md#options-every-command-shares). When two people or agents work on one project,
`--if-project-hash` stops a change that was based on an old state.

## Runs

`.attest/runs.db` holds the runs. Each one stores a snapshot of the resources it used, so old results keep
their meaning after you edit a file. `attest eval run` creates it, and so does `attest agent test --record`. You
cannot edit a run.

[Evaluation lifecycle](./eval-lifecycle.md) explains how resources become a run, and
[file layout](../reference/file-layout.md) lists every file.
