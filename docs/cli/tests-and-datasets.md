# Tests and datasets

## Copy-paste example

Create a test and import one direct JSONL case:

```sh
printf '%s\n' '{"id":"refund-basic","input":"refund policy","expected":"refund policy"}' > cases.jsonl
attest test add smoke --agent support --metric exact --output json
attest test case import smoke ./cases.jsonl --output json
attest test case list smoke --output json
```

## Prerequisites

- Run inside an Attest project.
- The example expects existing agent `support` and metric `exact` resources.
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
A `test case import` that reads more than 100 rows adds the `direct_case_count_high` warning. The
check counts that one import's rows, not the test's total, and the command still succeeds.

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
attest test case add smoke --id ping --input '"ping"' --expected '"pong"' --tag fast
attest test dataset add smoke regression --name "Regression set"
attest test dataset attach smoke shared --tag billing
```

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

A story runs and grades several turns as one case. Turn zero uses the case's authored `input`
and has the reserved id `first`. Add at least one entry in `story.turns` with a unique, nonblank
id. Each entry provides either an authored `input` of any JSON type or nonblank `generate`
instructions. The case and each turn may supply `expected` for that turn's graders. A turn's
`metric_overrides` apply on top of the case's overrides for that turn.

Save an array like this as `stories.json`.

```json
[
  {
    "id": "shipping-label",
    "input": "Create a shipping label for Paris.",
    "expected": { "city": "Paris" },
    "story": {
      "turns": [
        {
          "id": "add-weight",
          "input": { "kg": 2 },
          "expected": { "city": "Paris", "kg": 2 }
        },
        {
          "id": "confirm",
          "generate": "As the customer, ask the agent to confirm the label."
        }
      ]
    }
  }
]
```

Configure a writer on the test before running generated turns. An agent writer uses an existing
agent resource. A model writer takes a provider/model name and uses the same provider credentials
as [judges](../specs/metric-contract.md#judges-kind-judge).

```sh
attest test edit shipping --turn-writer-agent customer
attest test dataset import shipping ./stories.json --as labels
attest project validate
attest eval run shipping --case shipping-label --output jsonl
attest show case shipping-label
```

`test add` and `test edit` accept `--turn-writer-agent <id>` or
`--turn-writer-model <provider/model>`. Use one flag. The corresponding JSON request
sets `turn_writer` to `{"agent_id":"customer"}` or `{"model":"anthropic/claude-sonnet-5"}`.
For `test.add` it belongs inside `test`. For `test.edit` it belongs alongside `test_id`.
For direct authoring, repeat `--turn` in display order.

```sh
attest test case add shipping --id label --input '"Create a label for Paris."' \
  --turn '{"id":"weight","input":{"kg":2}}' \
  --turn '{"id":"confirm","generate":"Ask the agent to confirm the label."}'
```

Direct cases and JSONL dataset rows use the same shape. Rename `story.edits` to `story.turns`
in existing project files. Writers live on tests so different tests can reuse the same dataset
with different writers.

A grader can return `details.storyFeedback` with instructions for the next turn.

```json
{
  "score": 0,
  "pass": false,
  "details": {
    "storyFeedback": [{ "id": "city", "instruction": "Restore Paris as the destination." }]
  }
}
```

Attest uses the first instruction per id in metric order. It appends those instructions to authored
strings. For authored JSON objects, arrays, numbers, booleans and null, it sends them separately
as `story.corrections`. For generated turns it sends them only to the writer. The writer sees its
instructions, the previous inputs and outputs, and the corrections. The tested agent sees the
effective input and the same history. Expected values and grades stay with the graders.

Every turn must pass for the story to pass. A failed check allows the story to continue and still
counts as a failure after a repair. If an agent, writer or required metric errors, Attest saves that
turn, stops that story and continues the other cases. These runs exit 4.

The JSONL event `case_completed.data.story_turns` lists verdicts and receipt paths. The same
index appears at `result.resource.stories[].story_turns` in `show run --output json`, for the stories
among the listed cases. Add `--cases all` for the stories that passed.
`attest show case <case-id>` prints each turn's effective input, output or error, writer and
metrics, and the case reason names the turn that failed. The database holds this evidence. Attest
also saves each turn, with its inline artifacts, under
`.attest/stories/<run-id>/<test-id>/<case-id>/` before sending the next request.

## Interactive import

The import wizard follows the [prompt rules](./index.md#prompts-and-non-interactive-runs). It reads
the source once, detects its format, and validates every row. For CSV without `--map`, it proposes
mappings only from exact header names:

| Case field | CSV headers it matches, in priority order |
| ---------- | ----------------------------------------- |
| `id`       | `id`, `external_id`                       |
| `input`    | `input`, `prompt`, `question`             |
| `expected` | `expected`, `ideal`, `answer`             |
| `params`   | `params`, `parameters`                    |
| `tags`     | `tags`                                    |

Accepting the proposal does not write. Attest prints a semantic dry run, then asks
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
  --sync upsert \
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
  "as": "regression",
  "import": {
    "format": "jsonl",
    "mapping": [{ "destination": "input", "source": "/prompt" }],
    "sync": "append",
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

| Format | Default records               | Mapping source syntax | Notes                                                                                                                                    |
| ------ | ----------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| CSV    | Header row plus data rows     | Exact header name     | At least one explicit or accepted guided mapping is required. RFC 4180 quoting, escaped quotes, CRLF, and quoted newlines are supported. |
| JSON   | Top-level array               | RFC 6901 JSON Pointer | `--records-pointer` may select a nested array.                                                                                           |
| JSONL  | One object per non-empty line | RFC 6901 JSON Pointer | Diagnostics retain physical line numbers.                                                                                                |

Destinations are canonical case fields or nested fields such as `input.question`. Use repeated
`--map destination=source`. Use repeated `--parse-json <source>` when a source string should be
decoded as JSON before assignment. Unsafe prototype-mutating destinations and overlapping parent
and child destinations are rejected.

Without mappings, JSON and JSONL objects are treated as canonical case candidates. Every row is
validated before any write. Malformed JSONL, invalid rows, missing mappings, and collisions are
aggregated in stable source order; diagnostics contain locations and repair hints but not source
values.

## Identity, dedupe, and synchronization

`--key <source>` derives identity from a source field. `--dedupe id|key|content` explicitly keeps
the first within-import duplicate for that basis and reports the decision. Without `--dedupe`, a
duplicate is an error.

`--sync append` is the default. Its default `--on-conflict error` prevents silent replacement;
`skip` retains the existing case and `update` replaces the matching case. `--sync upsert` requires
an explicit mapped id or `--key`; it updates matches in stable order and never deletes existing
rows absent from the source.

Updating an existing dataset requires `--sync upsert`. When other tests share the dataset, Attest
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
