# Write tests

A test names one agent, its cases and the metrics that grade them. A case has an `input` and, for most
checks, the `expected` answer for that input. You need a [connected agent](./agents.md) first.

## Add a test from a file

Write one JSON object per line. Each case carries its own `expected`:

```sh
cat > cases.jsonl <<'EOF'
{"id":"refund","input":"How long does a refund take?","expected":"5 days"}
{"id":"shipping","input":"Where do you ship?","expected":"Europe","tags":["smoke"]}
EOF
attest test add faq --agent text-bot --cases cases.jsonl --check output-contains
attest test case list faq
```

`--check output-contains` passes a case when the output contains its `expected` value.
`--check output-equals` needs an exact match. Both add the metric if the project does not have it. For any other
way to grade, [write a metric](./metrics.md) and attach it with `--metric <id>`.

The import is all or nothing. One bad row, and Attest changes nothing.

## Fields of a case

| Field              | Required | Meaning                                                                                    |
| ------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `input`            | yes      | Any JSON value. The agent receives it.                                                     |
| `expected`         | no       | Any JSON value. Metrics compare with it. The agent never receives it.                      |
| `id`               | no       | Lower-case letters, digits and `-`. Without it, Attest makes a stable id from the content. |
| `params`           | no       | An object passed to native agents and executable metrics.                                  |
| `tags`             | no       | A list of words to select cases with `--tag`.                                              |
| `folder`           | no       | A path such as `billing/refunds` to select cases with `--folder`.                          |
| `metric_overrides` | no       | `[{ "metric_id": "x", "enabled": false }]`, or a `threshold` for this case.                |
| `story`            | no       | More [turns](#stories) of a conversation.                                                  |

Add one case without a file:

```sh
attest test case add faq hours --input 'When are you open?' --expected '9 to 5' \
  --tag smoke --folder contact --params '{"locale":"en"}'
```

`--input`, `--expected` and `--params` take JSON. For the first two, text that is not JSON is read as
plain text. `--input 42` is a number. If the text looks like broken JSON, such as `True`, the result has the
warning `value_read_as_text`. Text that starts with `{`, `[` or `"` must be valid JSON.

## Import CSV and other shapes

A CSV with a column named `input` needs no mapping. The columns `id`, `expected`, `folder` and `tags`
are used too, and `tags` holds `a,b` or `a;b`. An empty cell in one of these four leaves the field out. For
other names, map every column you want:

```sh
cat > faq.csv <<'EOF'
question,answer
Do you ship to Spain?,Europe
Can I get a refund?,5 days
EOF
attest test case import faq faq.csv --map input=question --map expected=answer
```

`--map <case field>=<source>` can fill a nested field, such as `input.question=prompt`. The source is a
column name in CSV, and a [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) such as `/prompt` in
JSON and JSONL.

| Option                                  | Use                                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--format csv`, `json` or `jsonl`       | Needed when the file name does not show the format, and for `-` (stdin).                                         |
| `--records-pointer /data/rows`          | Where the array of records is, in a JSON file.                                                                   |
| `--parse-json <column>`                 | A CSV column that holds JSON. Repeatable.                                                                        |
| `--key <source>`                        | Make the case id from this field.                                                                                |
| `--on-conflict error`, `skip`, `update` | What to do with a case that exists. `error` is the default and changes nothing. `update` needs an id or `--key`. |
| `--dedupe id`, `key` or `content`       | Keep the first of several equal rows in this file. Without it, a duplicate is an error.                          |
| `--dry-run`                             | Show what would change.                                                                                          |

An import never deletes a case that the file leaves out. In JSON and JSONL, `"expected": ""` is a value to
compare with. In a CSV, name the column with `--parse-json` and give it the JSON value `""`, which CSV
writes as `""""""`. Two rows with the same content are fine when each has its own `id` or `--key`.

When an import fails, it names every problem at once, without repeating your data:

```text
project_invalid: Could not import bad.jsonl. Nothing was written.
Path: <source>
  line 1, /id: must be a lowercase slug
  line 2, /tags: Expected array | undefined
Hint: Repair this field to match attest.case.
```

In JSON, these are the entries of `error.details.diagnostics`, and `location` is the line and the field.

In a terminal, `attest test case import` asks for missing values and proposes a mapping. It shows the
change before it writes.

## Share cases with a dataset

A dataset is a set of cases that several tests can use. Use one when a test has more than about 100
cases, or when two tests need the same cases.

```sh
attest test add nightly --agent text-bot --metric output-contains
attest test dataset import nightly cases.jsonl --as regression
attest test add release --agent text-bot --metric output-contains
attest test dataset attach release regression --tag smoke
```

`--tag` attaches only the cases that have every named tag. A case id can appear only once in a test, so
importing a dataset fails when the test already has a direct case with one of its ids.

To change a dataset, import again under the same id:

```sh
attest test dataset import nightly cases.jsonl --as regression --on-conflict update
```

When other tests use the dataset, Attest lists them first. `attest test dataset add <test-id>
<dataset-id>` creates an empty one.

## Change a test

```sh
attest metric add output-equals --preset output-equals
attest test edit faq --name 'Customer questions' --add-metric output-equals
attest test edit faq --remove-metric output-equals
```

`test edit` changes the agent (`--agent`), the name, the metrics or the turn writer, and keeps the
cases. It accepts several `--add-metric` and `--remove-metric` flags.

## Set a pass gate

A test passes when every selected case passes. A pass gate allows some failures:

```sh
attest test edit faq --min-pass-rate 85% --max-failures 2
attest test edit faq --clear-pass-gate
```

`test add` takes the first two flags as well. With both limits, a run must satisfy both. A case that
could not be graded still ends the run with exit 4, whatever the gate says.

## Set limits for one test

The test file `attest/tests/<id>.json` can override the project's settings:

```json
{ "defaults": { "timeout_ms": 120000, "concurrency": 2, "eval_timeout_ms": 600000 } }
```

`timeout_ms` limits one call to the agent. `eval_timeout_ms` limits the whole run. After you edit a
file, run `attest project sync --yes`.

## Stories

A story is a case with several turns. The case's `input` is the first turn, with the id `first`. Each
follow-up has an `id`, and either an `input` or a `generate` instruction that a turn writer follows.
Attest grades every turn.

A native agent gets the earlier turns in `story.history`. This one uses them to answer:

```sh
cat > story-agent.mjs <<'EOF'
import { readFileSync } from 'node:fs';

const { protocol, input, story } = JSON.parse(readFileSync(0, 'utf8'));
const reasonGiven = story.history.some((turn) => turn.output === 'What happened?');
const output = reasonGiven ? `Refund approved for: ${input}` : 'What happened?';

console.log(JSON.stringify({ protocol, output }));
EOF
attest agent add story-agent --argv-json '["node","story-agent.mjs"]'
attest metric add story-check --preset output-equals
attest test add refunds --agent story-agent --metric story-check
attest test case add refunds broken-item --input 'I want a refund.' --expected 'What happened?' \
  --turn '{"id":"reason","input":"broken","expected":"Refund approved for: broken"}'
attest eval run refunds
attest show case broken-item
```

In a file, the same case is one line:

```json
{
  "id": "broken-item",
  "input": "I want a refund.",
  "expected": "What happened?",
  "story": {
    "turns": [{ "id": "reason", "input": "broken", "expected": "Refund approved for: broken" }]
  }
}
```

A turn may have its own `metric_overrides`. `attest eval run --first-turn-only` grades only the first
turn of each story.

### Let a writer play the user

A turn with `generate` holds an instruction. A turn writer turns it into the next message. The writer is
an agent, which receives `{ "instructions", "history", "corrections" }` as its input. Each entry of
`history` has `turn_id`, `input` and `output`. This writer reads the agent's last answer:

```sh
cat > writer.mjs <<'EOF'
import { readFileSync } from 'node:fs';

const { protocol, input } = JSON.parse(readFileSync(0, 'utf8'));
const { instructions, history, corrections } = input;
const lastAnswer = history.at(-1).output;
const output = [
  `You asked "${lastAnswer}"`,
  instructions,
  ...corrections.map((correction) => correction.instruction),
].join(' ');

console.log(JSON.stringify({ protocol, output }));
EOF
attest agent add customer --argv-json '["node","writer.mjs"]'
attest metric add mentions-screen --preset output-contains --value '"screen"'
attest test add written-refunds --agent story-agent --metric mentions-screen \
  --turn-writer-agent customer
attest test case add written-refunds cracked --input 'I want a refund.' \
  --turn '{"id":"reason","generate":"Say that the screen is cracked."}'
attest eval run written-refunds || true
attest show case cracked
```

The first turn fails, because its answer does not mention the screen. The written turn passes, and
`show case` prints the message the writer produced.

A writer that you connect as a plain command gets the same fields through placeholders, for example
`{{input/instructions}}` and `{{input/history/-1/output}}`. `-1` is the last entry of a list.

A model can write the turns instead: `--turn-writer-model anthropic/<model>` or `openai/<model>`. It
needs the key of that provider, like a [judge](./metrics.md#grade-with-a-model).

### Carry corrections into the next turn

An [executable metric](./metrics.md#grade-with-your-own-code) can return `corrections`, a list of
`{ "id", "instruction" }`. Attest gives them to the next turn only:

- A text `input` gets the instructions added at the end.
- Any other JSON `input` stays as it is, and the agent finds them in `story.corrections`.
- A `generate` turn gives them to the writer, not to the agent.

Two metrics may return the same `id`. Attest then keeps the one from the first metric. Return a correction
again on every turn until the agent has followed it.

An error in the agent, the writer, a hook or a metric ends that story, and the run exits 4. Other cases
continue.

## Rename, detach and remove

```sh
attest test case show faq refund
attest test case rename faq refund refund-time
attest test case remove faq hours --yes
attest test rename faq questions
attest test dataset detach release regression
attest test dataset rename regression shared-faq
attest test remove release --yes
```

Removing a test or a case asks for confirmation. In a script, `--yes` gives it.
`attest test dataset remove <dataset-id>` works only when no test uses the dataset. Otherwise the error
lists the detach commands to run.

Next: [choose metrics](./metrics.md), or [run the test](./eval-runs.md).
