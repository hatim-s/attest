# CLI guide

The Attest CLI separates authored resources from immutable evaluation records. Use this
page to find the canonical workflow, then use structured help for the exact installed
command contract.

## Discover commands without prose

```bash
attest help --output json
attest help agent add --output json
attest schema print attest.command-request --output json
attest errors --output json
```

`attest help --output json` returns an index: the usage and summary of every command, in under
10 KB. `attest help <command> --output json` describes one command: its arguments, options,
defaults, conflicts, implied flags, request schema id and examples. `common_options` lists the flags
that many commands share. Both are `attest.cli-help` documents in the `result` field of the
`attest.cli-result` envelope, and both leave out every field that is empty or false.
`attest <command> --help --output json` returns the same document. `schema print` puts the generated JSON Schema
in `result.schema`; `errors` puts the `attest.cli-errors` registry in `result`. These read-only commands do not create a project or a
run database.

## Workflow map

| Goal                         | Canonical guide                                                   | Primary commands                                                              |
| ---------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Create or inspect a project  | [Resource model](../concepts/resource-model.md)                   | `attest project init`, `attest project show`, `attest project validate`       |
| Register projects            | [Project registry and dashboard](#project-registry-and-dashboard) | `attest project list`, `attest project register`, `attest project unregister` |
| Connect and probe an agent   | [Agents](./agents.md)                                             | `attest agent add`, `attest agent import`, `attest agent test`                |
| Add cases or datasets        | [Tests and datasets](./tests-and-datasets.md)                     | `attest test add`, `attest test case import`, `attest test dataset import`    |
| Define scoring               | [Metrics](./metrics.md)                                           | `attest metric add`, `attest metric import`, `attest metric test`             |
| Execute and inspect          | [Evaluation runs](./eval-runs.md)                                 | `attest eval run`, `attest show case`, `attest diff`, `attest report`         |
| Upload and manage cloud runs | [Cloud commands](./cloud.md)                                      | `attest cloud login`, `attest cloud upload`, `attest cloud token create`      |
| Diagnose a failure           | [Error catalog](../reference/errors.md)                           | `attest errors --output json`                                                 |

`attest init` is short for `attest project init`. No other command has a second name.

## Global machine contract

Use `--output json` on discovery, project, resource, and eval commands for exactly one
`attest.cli-result` document on stdout. Unknown commands and invalid options also return
this envelope when JSON output is requested. A success
document contains `ok: true`, `command`, `project_hash_before`, `project_hash_after`, a
command-specific `result`, and `warnings`. A failure document contains `ok: false`,
`command`, and `error`, whose stable fields include `code`, `message`, and `retryable`.

Commands that support streaming accept `--output jsonl`. Every line is one
`attest.cli-event` document with `sequence`, `time`, `event`, and `data`; the final
line has `event: "result"`. Parser and preflight failures produce one result event at
sequence `0`, with `data.exit_code` and a failure envelope in `data.result`. See [evaluation lifecycle](../concepts/eval-lifecycle.md)
and [schemas](../reference/schemas.md).

Structured output implies non-interactive operation. Missing required input returns the
stable `cli_missing_input` error instead of prompting. For explicit non-interactive human
output, add `--non-interactive`.

Every command takes `--output`, which is always the format. A command that works on a project finds
it from a subfolder and takes `--project` and `--non-interactive`. All three may stand before or
after the command name. A command that reads no project, such as `trace convert`, refuses
`--project`.
`report` and `trace convert` write their file to `--output-file <path>`. `trace convert` without
that flag prints the trace, and with `--output json` it returns the trace in `result.trace`.
`web --output json` prints one document with the dashboard `url`, then stays running.

`--help` and `--version` print text, or one envelope with `--output json`.

Except line breaks and tabs, Attest never sends a control character from a project, an agent or an
error message to the terminal. It drops colour codes and prints any other control character as
`\u001b`. Resource and project names cannot contain control characters at all.

A usage error exits 2. For an unknown option, command or value it names the closest matches, such
as `--native-http` for `attest agent add x --url`, and the help command to run. JSON output lists
them in `error.details.suggestions`. An unknown agent, test or metric id gets the same treatment, with
up to ten ids that exist. A flag never counts as the value of the option before it:
write `--name=--output` to pass text that is also a flag.

## Naming rules

Every command follows these rules, and a new command must too.
`packages/cli/src/_tests_/command-results.test.ts` runs the commands and checks their results
against them, so add a new command there.

- JSON fields are snake_case. The field name ends in its unit or kind: `_ms`, `_count`, `_hash`,
  `_at`, `_path`.
- One thing has one name. A run is `run_id`, a test `test_id`, a case `case_id`, a metric
  `metric_id`, a story turn `turn_id`, and the hash of what a run executed `snapshot_hash`. Several ids are
  `test_ids`. Two runs side by side are `baseline_` and `candidate_`.
- `total_cases` counts the cases of the run, or of the test in a list of tests. `available_cases`
  counts the cases of the selected tests before the filters.
- An authored resource document keeps `id`, because the document is the resource. A field that
  points to it from elsewhere is `agent_id`, `test_id`, `metric_id` or `dataset_id`.
- `list` returns `{ "items": [...] }` and adds `resource_type`. `show` returns `resource_type` and
  `resource`. The type is singular in both: `run`, `test`, `case`. A list item is a summary, so
  it has no `schema`. The documents `show` returns do.
- A command that changes the project returns `resource` with the `type` and `id` it touched, and
  `test_id` for a case. It also returns `operations`, `committed` and `dry_run`.
  `attest schema print change-result` has every field.
- A bounded list says what it left out in `omitted_` plus the name of the list.
- `--output` is the format. A command that writes one file takes `--output-file <path>` and returns
  `output_path`. An extra file next to the result has a flag named after its format, such as
  `--junit`.
- An output path typed as a flag may point anywhere, and a relative one starts from the current
  folder. An output path that comes from a file must stay inside the project. Neither may name
  `attest.project.json` or anything in `attest/` or `.attest/`.
- A command with more options than fit on a screen puts them in groups with Commander's
  `optionsGroup`, in the order a person decides on them. The last group is `Saving and output`.
- `add` takes the new id as an argument. `import` takes it as `--as`, because its argument is the
  source. Only a case can go without an id: `test case add <test-id> [case-id]` makes one from the
  content.
- `--force` goes ahead where the command would stop to protect something. `report` and
  `trace convert` replace an existing file, and `eval cancel` marks a run interrupted whose owner
  Attest cannot check. `import --replace` is for a resource that already exists.
- A command that reads run history first marks runs whose owner is gone as failed, and says so on
  stderr. Pass `onRepair` to its local function. A run that something other than its cases ended has a
  `reason` with a `code`.
- A name, path or message from a file or an agent goes through `toTerminalLine` or
  `toTerminalText` before a person sees it.
- A change that needs `--yes` fails with `cli_missing_input` and the path `--yes`.
- `error.path` names what the caller typed: a flag such as `--agent`, an argument such as
  `<test-id>`, or a JSON pointer such as `/test/agent_id` when `--from-json` supplied the request.
  It is absent when nothing that was typed is at fault. Ids go in `error.details`, and a file goes
  in `error.details.file`.
- A command that takes a run accepts its full id or `latest`, the newest finished run. For
  `eval cancel` it is the newest run that is still going, and for `--baseline` the newest completed
  run of the same tests. A run that does not exist is `resource_not_found` everywhere.
- The files under `.attest/` and `ATTEST_HOME` and the HTTP routes of `attest web` are not command
  output and keep their own names.

## Prompts and non-interactive runs

Prompts require human output, both input and output TTYs, no `--from-json`, no
`--non-interactive`, and `CI` other than the exact string `true`. Structured output
never prompts. Supply missing values explicitly for automation.

## Rename and remove

```text
attest agent rename <id> <new-id>
attest agent remove <id> [--cascade]
attest metric rename <id> <new-id>
attest metric remove <id> [--detach]
attest test rename <id> <new-id>
attest test remove <id>
attest test case rename <test-id> <case-id> <new-id>
attest test case remove <test-id> <case-id>
attest test dataset rename <id> <new-id>
attest test dataset remove <id>
```

Renames update references atomically. Use `test edit` to reassign an agent before
removing it. Agent removal with `--cascade` deletes dependent tests and their direct
cases and requires confirmation, including for a turn-writer-only dependency.
Metric removal uses `--detach` because it removes references while preserving the
tests and cases. For an attached dataset, run the detach commands returned by
the removal error.

Use `--replace` with `agent add`, `agent import`, `metric add`, or `metric import`
to replace a definition under its existing id. Use `eval run --agent <id>` to choose
another agent for one run.

## Mutation controls

All authored-resource mutations share these controls:

```text
--dry-run                    validate and return the semantic diff without writing
--yes                        accept confirmation; never invent missing values
--from-json <path|->         read one attest.command-request document
--if-project-hash <sha256>   reject a stale write instead of overwriting it
```

Use `--if-project-hash` with `project_hash_after` from a read or a committed mutation.
A dry-run's `project_hash_after` describes the proposed state; use its
`project_hash_before` when committing that proposal. A mismatch returns `project_changed`
and exit code `3`; refresh the project state and rebuild the request before retrying.

## Accept edits made outside Attest

After editing resource files by hand or resolving a Git merge that touches the
manifest, review the resource changes with `attest project sync --dry-run`.
Run `attest project sync --yes` to accept them. Sync validates the authored files,
adds valid new resource files to the manifest, and drops entries for missing
files. For changed resources, the preview compares their recorded and current
hashes. The previous field values are unavailable on disk.

The JSON request uses `command: "project.sync"`. If you use `--if-project-hash`,
pass `result.sync_preview.authored_project_hash` from the preview. The preview
also returns `manifest_hash_before` for the file it read. The top-level
`project_hash_before` uses the ordinary project hash and is null when old
dataset metadata is unavailable.

## Project and inspection commands

```text
attest project init [directory] [--name <name>]
attest project show
attest project sync [--dry-run] [--yes]
attest project validate
attest list agents|tests|datasets|metrics|runs
attest show agent|test|dataset|metric <id>
attest show run <run-id|latest> [--cases all|failing]
attest show case <case-id> [--run <run-id|latest>] [--test <test-id>]
attest schema list
attest schema print <schema-id>
attest errors [--output human|json]
```

For a working end-to-end sequence, use the [quickstart](../quickstart.md). For canonical
paths and references, use the [resource model](../concepts/resource-model.md).

## Project registry and dashboard

Attest keeps one global registry of the local projects that use it, and can serve every
registered project from one dashboard process. The registry lives at
`~/.attest/projects.json`, or under `ATTEST_HOME` when that variable is set. See
[file layout](../reference/file-layout.md#project-registry) for the stored shape.

```text
attest project list [--output human|json]
attest project register [directory] [--name <name>]
attest project unregister <id>
```

`attest project init` registers the project after it writes the manifest. A project that
predates the registry joins it with `attest project register`, which defaults to `.`. The
manifest supplies the name and project id; without a manifest the name is the directory
basename, and `--name <name>` overrides it. Adding a root that is already registered
changes nothing and returns the existing entry. `project unregister` takes the `id` that `project list`
shows, or the project directory. It leaves the project files alone.

If the registry cannot be written, `project init` keeps the manifest it already wrote and
reports the failure with the `attest project register <dir>` command to run instead.

`attest web` opens the local dashboard.

`attest web` inside a project serves that one project. `attest web --all` serves every
registered project instead, and cannot be combined with `--store`.

```sh
attest project register ~/Projects/workflow-code --output json
attest web --all --no-open
```

A registered project whose `.attest/runs.db` does not exist yet appears with no runs.
Serving it does not create the store.

With more than one project the dashboard opens at `/projects`, a table with one row per
project: its root, the runs on its newest page (`100+` when more exist), its latest run, and
the passed, failed and error counts of its latest finished run. Projects with the most recent
run come first; projects with no runs come last. The project picker in the top bar opens
another project or returns to the table. Opening another project drops the branch and label
filters.

## Integration transports

- [Native](../integrations/native.md)
- [cURL and HTTP](../integrations/curl-and-http.md)
- [Managed CLI processes](../integrations/cli-processes.md)
- [Polling and streams](../integrations/polling-and-streams.md)
- [Callbacks](../integrations/callbacks.md)
- [WebSockets](../integrations/websockets.md)

Each transport ultimately exchanges the
[agent protocol](../specs/agent-contract.md); executable metrics use the
[metric protocol](../specs/metric-contract.md).
