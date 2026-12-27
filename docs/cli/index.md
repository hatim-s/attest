# Command reference

This page lists every command and the rules they share. If you are new, start with the
[quickstart](../quickstart.md).

## Find a command

| Goal                      | Commands                                                                                                            | Guide                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Create a project          | `attest init`, the short form of `attest project init`                                                              | [Quickstart](../quickstart.md)                                      |
| Check or repair a project | `attest project show`, `project validate`, `project sync`                                                           | [Edit files by hand](#edit-files-by-hand)                           |
| Connect an agent          | `attest agent add`, `agent import`, `agent test`, `agent rename`, `agent remove`                                    | [Connect your agent](./agents.md)                                   |
| Write tests               | `attest test add`, `test edit`, `test rename`, `test remove`                                                        | [Write tests](./tests-and-datasets.md)                              |
| Manage cases              | `attest test case add`, `case import`, `case list`, `case show`, `case rename`, `case remove`                       | [Write tests](./tests-and-datasets.md)                              |
| Share cases between tests | `attest test dataset add`, `dataset import`, `dataset attach`, `dataset detach`, `dataset rename`, `dataset remove` | [Datasets](./tests-and-datasets.md#share-cases-with-a-dataset)      |
| Choose how to grade       | `attest metric add`, `metric import`, `metric test`, `metric rename`, `metric remove`                               | [Choose metrics](./metrics.md)                                      |
| Run and stop              | `attest eval run`, `eval cancel`                                                                                    | [Run an evaluation](./eval-runs.md)                                 |
| Read results              | `attest list runs`, `show run`, `show case`                                                                         | [Read a failure](./read-a-failure.md)                               |
| Compare and share         | `attest diff`, `report`                                                                                             | [Compare runs](./compare-runs.md)                                   |
| Open the dashboard        | `attest web`, `project list`, `project register`, `project unregister`                                              | [Dashboard](./dashboard.md)                                         |
| Convert a trace           | `attest trace convert`                                                                                              | [Trace schema](../specs/trace-schema.md#convert-opentelemetry-data) |
| Use the hosted dashboard  | `attest cloud ...`                                                                                                  | [Cloud commands](./cloud.md)                                        |
| Look something up         | `attest help`, `errors`, `schema list`, `schema print`                                                              | [Discover commands](#discover-commands)                             |

`attest list` takes `agents`, `tests`, `datasets`, `metrics` or `runs`. `attest show` takes `agent`, `test`,
`dataset`, `metric`, `run` or `case`, and an id.

## Discover commands

```sh
attest help
attest help agent add
attest help --output json
attest help agent add --output json
attest schema print attest.command-request --output json
attest errors --output json
```

`attest help --output json` returns the usage of every command in `result.commands`. With a command, it
returns that command's own options, constraints and examples in `result.command`. Fields that are empty or
false are left out. The options that many commands share, such as `--dry-run`, are only in
`result.common_options` of the first form. `attest <command> --help` prints all of them as text.

## Machine output

`--output json` works on every command. It prints exactly one `attest.cli-result` document on stdout, also
for a usage error, and never asks a question:

```json
{
  "schema": "attest.cli-result",
  "ok": true,
  "command": "agent.add",
  "project_hash_before": "<sha256>",
  "project_hash_after": "<sha256>",
  "result": {},
  "warnings": []
}
```

```json
{
  "schema": "attest.cli-result",
  "ok": false,
  "command": "agent.add",
  "error": {
    "code": "cli_missing_input",
    "message": "...",
    "path": "--argv-json",
    "retryable": false
  }
}
```

- Branch on `ok` and `error.code`. The message can change between versions.
- `error.path` names the flag, argument or request field at fault, `error.hint` says what to do, and
  `error.details.suggestions` lists the closest names after a typo.
- A command that changes the project returns the next command to run in `result.next_command`.
- A run that finished with failing cases has `ok: true` and exit code 1. See
  [the result of a run](./eval-runs.md#the-result).

[Schemas](../reference/schemas.md) and [errors](../reference/errors.md) have the details.

## Options every command shares

| Option              | On                              | Meaning                                                                             |
| ------------------- | ------------------------------- | ----------------------------------------------------------------------------------- |
| `--output <format>` | every command                   | `human` or `json`. `eval run` also takes `jsonl`.                                   |
| `--project <dir>`   | commands that work on a project | The project folder. Without it, Attest looks in the current folder and its parents. |
| `--non-interactive` | commands that could ask         | Fail with `cli_missing_input` instead of asking.                                    |
| `--help`            | every command                   | Print the help.                                                                     |

`--output`, `--project` and `--non-interactive` may stand before the command or after it, so
`attest --output json list agents` and `attest list agents --output json` are the same. Only
`--output jsonl` must come after `eval run`.

`--output` is always a format, never a file. `report` and `trace convert` write their file to
`--output-file`, and `eval run` writes JUnit to `--junit`.

Attest asks for missing values only when input and output are both a terminal, the output is `human`, and
`CI` is not `true`.

Commands that change the project also take:

| Option                       | Meaning                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `--dry-run`                  | Show what would change and write nothing.                                     |
| `--yes`                      | Confirm. It does not fill in missing values.                                  |
| `--from-json <path>`         | Read the whole request from a file, or from stdin with `-`.                   |
| `--if-project-hash <sha256>` | Stop with `project_changed` if someone changed the project since you read it. |

Take the hash from `project_hash_after` in the JSON result of any command. After a dry run, use
`project_hash_before`, because a dry run's "after" describes a state that does not exist yet.

`attest schema print attest.command-request` describes the request of each command.

## Edit files by hand

`attest.project.json` stores a hash of every file under `attest/`. After you edit one, or resolve a merge
conflict, accept the change:

```sh
attest project sync --dry-run
attest project sync --yes
```

`sync` checks the files, adds new ones to the manifest and drops the ones you deleted. Before that, other
commands stop with `project_invalid`. In a merge conflict, take either side of `attest.project.json` and run
`sync`.

With `--if-project-hash`, `sync` takes `result.sync_preview.authored_project_hash` from its dry run.

`attest project validate` checks every file and reference without changing anything.
[File layout](../reference/file-layout.md) shows where each file goes.

## Naming rules

These rules hold for every command. In the source, `packages/cli/src/_tests_/command-results.test.ts` checks
them, so a new command goes there too.

- JSON fields are snake_case, and the name ends in its unit or kind: `_ms`, `_count`, `_hash`, `_at`,
  `_path`.
- One thing has one name: `run_id`, `test_id`, `case_id`, `metric_id`, `turn_id`. Several ids are
  `test_ids`. Two runs side by side are `baseline_` and `candidate_`. `snapshot_hash` is the hash of what a
  run executed.
- `total_cases` counts the cases of a run, or of a test in a list. `available_cases` counts the cases of the
  selected tests before the filters.
- A resource document has an `id`. Everything that points to it uses `agent_id`, `test_id`, `metric_id` or
  `dataset_id`.
- `list` returns `items` and a `resource_type`. `show` returns a `resource_type` and a `resource`. The type
  is singular.
- A command that changes the project returns `resource`, `operations`, `committed` and `dry_run`. See
  `attest schema print change-result`.
- A shortened list says how much it left out in `omitted_` plus its name.
- A command that writes one file takes `--output-file` and returns `output_path`. An extra file has a flag
  named after its format, such as `--junit`.
- A path typed as a flag may point anywhere and starts from the current folder. A path in a request file
  must stay in the project. Neither may be `attest.project.json` or in `attest/` or `.attest/`.
- `add` takes the new id as an argument. `import` takes it as `--as`, because its argument is the source.
  Only a case can go without an id.
- `--force` goes ahead where the command would stop to protect something. `--replace` is for a resource that
  exists.
- A command that takes a run accepts its id or `latest`: the newest finished run. For `eval cancel` it is the
  newest run that is still going, and for `--baseline` the newest completed run of the same tests.
- A command that reads runs first marks the ones whose process is gone as failed, and says so on stderr.
- `error.path` names what you typed. Ids and files go in `error.details`.
- Attest removes control characters from names, paths and messages before it prints them.
- A command with more options than fit on a screen puts them in groups, in the order you decide on them.
- Files under `.attest/` and `ATTEST_HOME`, and the HTTP routes of `attest web`, keep their own names.
