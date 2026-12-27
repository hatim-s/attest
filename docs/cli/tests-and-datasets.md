# Tests and datasets

## Copy-paste example

Create a test with one direct JSONL case and a metric that compares the output with `expected`:

```sh
printf '%s\n' '{"id":"refund-basic","input":"refund policy","expected":"refund policy"}' > cases.jsonl
attest test add smoke --agent support --cases ./cases.jsonl --check output-equals --output json
attest test case list smoke --output json
```

## Prerequisites

- Run inside an Attest project.
- The example expects an existing agent `support`.
- Use UTF-8 CSV, JSON, or JSONL input. Stdin imports must include `--format` when the format cannot
  be inferred from a filename.

## Expected files

`test add` writes the test file and a direct-case import updates it. A dataset import also writes the
dataset's data and metadata files and updates the manifest. See
[File layout](../reference/file-layout.md) for the paths. Authoring does not create
`.attest/runs.db`.

## Expected stdout

Each command prints one [`attest.cli-result`](../reference/schemas.md#attestcli-result). An
import's `result` holds read, inserted, updated, and skipped row counts, plus each dedupe decision.
An import of more than 100 rows into a test adds the `direct_case_count_high` warning. The check
counts that one import's rows, not the test's total, and the command still succeeds. A CSV import
without `--map` that leaves columns out adds `columns_ignored` with their names.

## Cleanup

```sh
attest test remove smoke --yes --output json
rm -f cases.jsonl
```

## Resource model

A test names exactly one agent, zero or more metrics, direct cases, and dataset attachments. A
dataset is a reusable project resource; attaching it does not copy rows into the test. Attachment
tags filter a dataset to rows containing every configured tag.

```sh
attest test add smoke --agent support --metric exact --output json
attest test case add smoke ping --input '"ping"' --expected '"pong"' --tag fast
attest test dataset add smoke regression --name "Regression set"
attest test dataset attach smoke shared --tag billing
```

`--input` and `--expected` take JSON. Text that is not JSON and does not start with `{`, `[` or `"` is
read as plain text, so `--input hello` and `--input '"hello"'` are the same. The result then has the
warning `value_read_as_text`. `--input 42` stays a number.

`test add --cases <file>` imports the cases in the same transaction, so a bad row leaves no
half-made test behind. It takes the same `--format`, `--map`, `--parse-json` and
`--records-pointer` flags as `test case import`. `--check output-equals` or
`--check output-contains` attaches the metric with that id and adds it when the project has none.
If a metric with that id makes a different comparison, the command fails and changes nothing. It
also fails when no case has an `expected` value, and warns when only some lack one. In a
`test.add` request these are `case_import: { source, options }` and `check`.

Case ids may be explicit. When omitted, Attest derives a stable id from logical case content; the
fingerprint excludes dataset identity, so moving a case between a direct test and a dataset or
renaming a dataset does not change the generated id.

## Edit a test

Use `test edit` to change a test's agent, name, attached metrics, or turn writer. It
keeps direct cases, dataset attachments, and settings you leave out. Repeat
`--add-metric` or `--remove-metric` for multiple metrics. The command rejects
duplicate additions, missing attachments, unknown ids, and requests with no edit fields. Reassigning a test to its current agent succeeds without changing the project.

```sh
attest test edit smoke --agent support-v2 --name "Support smoke" \
  --add-metric accuracy --remove-metric old-check --dry-run
```

Use `--if-project-hash` to guard against intervening edits. To send a
`test.edit` request with `--from-json`, use `test_id` and the fields you want to
change, such as `agent_id`, `name`, `add_metrics`, or `remove_metrics`.
You can also set individual fields under `defaults` and `pass_gate` in JSON.
A metric with a case override must stay attached while the override exists.

## Set a pass gate

Use `--min-pass-rate 85%` or `--min-pass-rate 0.85` to set the required fraction
of passing cases. Use `--max-failures 2` to limit cases that did not pass. You
can set both limits with `test add` or `test edit`. Clear them with
`test edit smoke --clear-pass-gate` or `pass_gate: null` in a JSON edit request.

See [how eval results report pass gates](./eval-runs.md#pass-gates).

Attest warns when a test cannot grade a case. Attach a metric before running
the test. For a story, at least one of the turns in the run must have a metric.

## Stories

A story runs and grades several turns as one case. The case's `input` is turn zero, with id
`first`. Put at least one follow-up in `story.turns`. Each follow-up has a unique nonblank
`id` and either a JSON `input` or a nonblank `generate` instruction. A turn can supply its own
`expected` and `metric_overrides`. Direct cases and dataset rows have the same shape.

### Run a two-turn story

In a scratch directory, save the agent below. It answers the refund request and reads the
current turn id and any repair instructions. The assertion compares each answer with that
turn's expected value.

```sh
cat > agent.mjs <<'JS'
import { readFileSync } from 'node:fs';
const { protocol, input, story } = JSON.parse(readFileSync(0, 'utf8'));
const output = {
  first: 'What happened?',
  reason: 'Refund approved.',
  deadline: 'two weeks',
  repair: typeof input === 'string' && input.includes('Give the refund deadline in days.')
    ? '30 days'
    : 'unknown',
  final: 'two weeks',
}[story.turn_id];
console.log(JSON.stringify({ protocol, output }));
JS
attest project init .
attest agent add support --argv-json '["node","./agent.mjs"]'
attest metric add exact --assert-json '{"equals":{"path":"$.output","value_from":"$.expected"}}'
attest test add refunds --agent support --metric exact
attest test case add refunds basic --input '"I want a refund."' \
  --expected '"What happened?"' \
  --turn '{"id":"reason","input":{"reason":"broken"},"expected":"Refund approved."}'
attest eval run refunds --case basic --output jsonl
```

### Generate a turn and ask for a correction

The test chooses one writer. To use an agent resource, pass `--turn-writer-agent <id>` to
`test add` or `test edit`. To use a model, pass `--turn-writer-model <provider/model>`.
The model provider must be `anthropic` or `openai`. The matching JSON command request field
is `turn_writer`, with either `{ "agent_id": "customer" }` or
`{ "model": "openai/gpt-4o-mini" }`. Place it inside `test` for `test.add` and alongside
`test_id` for `test.edit`.

This example uses a script writer and an executable metric that asks the agent to correct a
wrong refund deadline. The final turn disables the corrections metric for that turn only. The
exact metric still runs.

```sh
cat > writer.mjs <<'JS'
import { readFileSync } from 'node:fs';
const { protocol, input } = JSON.parse(readFileSync(0, 'utf8'));
const output = [input.instructions, ...input.corrections.map(({ instruction }) => instruction)].join(' ');
console.log(JSON.stringify({ protocol, output }));
JS
cat > corrections.mjs <<'JS'
import { readFileSync } from 'node:fs';
const { case: row, output } = JSON.parse(readFileSync(0, 'utf8'));
const corrections = row.story.turn_id === 'deadline' && output !== row.expected
  ? [{ id: 'eta', instruction: 'Give the refund deadline in days.' }]
  : [];
console.log(JSON.stringify({ score: 1, pass: true, corrections }));
JS
attest agent add customer --argv-json '["node","./writer.mjs"]'
attest metric add corrections --preset command --argv-json '["node","./corrections.mjs"]' --yes
attest test add refunds-with-writer --agent support --metric exact --metric corrections
attest test edit refunds-with-writer --turn-writer-agent customer
attest test case add refunds-with-writer follow-up --input '"I want a refund."' \
  --expected '"What happened?"' \
  --turn '{"id":"deadline","generate":"How long will the refund take?","expected":"30 days"}' \
  --turn '{"id":"repair","input":"Please check that again.","expected":"30 days"}' \
  --turn '{"id":"final","input":"Confirm the deadline.","expected":"30 days","metric_overrides":[{"metric_id":"corrections","enabled":false}]}'
attest project validate
attest eval run refunds-with-writer --case follow-up --output jsonl > run.jsonl || test "$?" -eq 1
attest show case follow-up --output json
```

Only the preceding turn's corrections carry forward. Attest takes the first instruction per id,
in metric order. A string turn gets corrections appended to its input. Other authored JSON turns
get them in `story.corrections` with the input intact. A generated turn sends corrections only to
the writer, then passes the writer's output to the tested agent. Attest delivers
messages as written and redacts the stored evidence. Graders see the current expectation and
the earlier inputs and outputs. The agent and writer see the history of actual messages.

The story above fails on `deadline` and `final`, so the run exits 1 even though `repair` passes.
A writer, agent, hook, or required metric error stops its story and the run exits 4. Other cases
continue. Use `--first-turn-only` to grade just `first`.

`show case` reports the stored input, output or error, expectation, and metrics for each turn. It
says where each turn's corrections went, and at which turn the story stopped and why.
Older runs without a stored definition display a warning. The JSONL event
`case_completed.data.turn_receipts` and `show run --output json` list verdicts and receipt paths.
Attest writes each receipt before dispatching the next turn. The database keeps full evidence
under `diagnostics.storyTurns`.

## Interactive import

The import wizard follows the [prompt rules](./index.md#prompts-and-non-interactive-runs). It reads
the source once, detects its format, and validates every row. For a CSV without `--map` and without
an `input` column, it proposes a mapping from these headers. Case does not matter:

| Case field | CSV headers it recognizes, in priority order     |
| ---------- | ------------------------------------------------ |
| `id`       | `id`, `external_id`, `case_id`                   |
| `input`    | `input`, `prompt`, `question`                    |
| `expected` | `expected`, `ideal`, `answer`, `expected_output` |
| `folder`   | `folder`                                         |
| `tags`     | `tags`                                           |

Without prompts, the error suggests the same mapping as `--map` flags. Accepting the proposal does not write. Attest prints a semantic dry run, then asks
`Apply this import? [y/N]`. The write is bound to that preview's project hash. `--yes` skips the
confirmation but does not infer missing mappings.

## Non-interactive and JSON flows

Without prompts, supply every required value:

```sh
attest test case import smoke ./cases.csv \
  --format csv \
  --map id=external_id \
  --map input.question=prompt \
  --map expected=answer \
  --key external_id \
  --on-conflict update \
  --output json
```

For an agent-authored request, use one strict `attest.command-request` document:

```json
{
  "schema": "attest.command-request",
  "command": "test.dataset.import",
  "test_id": "smoke",
  "source": "./cases.jsonl",
  "dataset_id": "regression",
  "import": {
    "format": "jsonl",
    "mapping": [{ "destination": "input", "source": "/prompt" }],
    "on_conflict": "error"
  }
}
```

```sh
attest test dataset import --from-json ./dataset-import.json --output json
```

`--from-json -` reads the request from stdin, so stdin cannot also be the tabular source. Put
`dry_run`, `yes`, and `if_project_hash` in the request itself.

## CSV, JSON, and JSONL mapping

| Format | Default records               | Mapping source syntax | Notes                                                                                                          |
| ------ | ----------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------- |
| CSV    | Header row plus data rows     | Exact header name     | An `input` column needs no mapping. RFC 4180 quoting, escaped quotes, CRLF, and quoted newlines are supported. |
| JSON   | Top-level array               | RFC 6901 JSON Pointer | `--records-pointer` may select a nested array.                                                                 |
| JSONL  | One object per non-empty line | RFC 6901 JSON Pointer | Diagnostics retain physical line numbers.                                                                      |

Destinations are canonical case fields or nested fields such as `input.question`. Use repeated
`--map destination=source`. Use repeated `--parse-json <source>` when a CSV column holds
JSON. JSON and JSONL values already have their types, so the flag fails for those sources. Unsafe prototype-mutating destinations and overlapping parent
and child destinations are rejected.

Without mappings, JSON and JSONL objects are treated as canonical case candidates. A CSV with a
column named exactly `input` maps `id`, `input`, `expected`, `folder` and `tags` by name. The first
`--map` turns that off, so map every column you want. An empty `id`, `expected`,
`folder` or `tags` cell leaves the field out. In JSON and JSONL, `"expected": ""` is a value to compare with, and a `tags` cell lists tags as `a,b` or `a;b`. A source without records fails, in
every format. Every row is
validated before any write. Malformed JSONL, invalid rows, missing mappings, and collisions are
aggregated in stable source order; diagnostics contain locations and repair hints but not source
values.

## Identity, dedupe, and existing cases

`--key <source>` derives identity from a source field. `--dedupe id|key|content` explicitly keeps
the first within-import duplicate for that basis and reports the decision. Without `--dedupe`, a
duplicate is an error.

`--on-conflict` says what happens to a case that already exists. `error` is the default and writes
nothing, `skip` keeps the existing case, and `update` replaces it. `update` needs a mapped id or
`--key`, because Attest must know which case each record is. No choice deletes a case that the
source leaves out.

To import into a dataset that exists, pass `--on-conflict update`. When other tests share the dataset, Attest
previews every affected test, and `yes: true` skips only the final confirmation. If a generated or
explicit id collides with a direct case or an attached dataset case, the whole import fails and
nothing is written.

## Repair an import

| Failure identity    | Typical diagnostic                                                 | Repair                                                                                           |
| ------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `cli_missing_input` | No safe CSV mapping or a required id/source is absent              | Add explicit `--map`, `--as`, test id, and source values.                                        |
| `cli_usage`         | Invalid format, mapping syntax, JSON pointer, UTF-8, or size limit | Read every `error.details.diagnostics` entry, repair the source/options, then rerun `--dry-run`. |
| `project_invalid`   | Duplicate/colliding cases, invalid case shape, or broken reference | Resolve all reported locations; no partial rows were written.                                    |
| `project_changed`   | Project hash changed after preview                                 | Reload the project, rebuild the request, preview again, and retry with the new hash.             |
| `project_locked`    | Another mutation owns the writer lock                              | Wait for the owner; never remove a live lock.                                                    |

For CSV, verify exact header spelling. For JSON/JSONL, verify pointers begin with `/` and escape `~`
as `~0` and `/` as `~1`. A failed import is zero-write; do not attempt to repair generated files by
hand before reading the full aggregate diagnostic list.

## Dataset and case lifecycle

```sh
attest test case show smoke refund-basic --output json
attest test case rename smoke refund-basic refund-renamed --yes --output json
attest test case remove smoke refund-renamed --yes --output json

attest test dataset import smoke ./cases.jsonl --as regression --output json
attest test dataset detach smoke regression --output json
attest test dataset rename regression regression-renamed --yes --output json
attest test dataset remove regression-renamed --yes --output json
```

`test dataset remove` fails while any test is attached and returns the detach commands to run.

## Agent-readable contract

Treat an import as all-or-nothing and read every entry in `error.details.diagnostics` before
retrying. The general steps are in [Errors](../reference/errors.md#repair-steps-for-agents).
