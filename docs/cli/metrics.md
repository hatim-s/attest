# Choose metrics

A metric grades one output. It returns a score, a pass or fail, and a reason. A case passes when all
metrics of its test pass. You create a metric once and attach it to any number of tests.

## Which metric do I need?

| You want to check                         | Preset                                 | You must pass                                |
| ----------------------------------------- | -------------------------------------- | -------------------------------------------- |
| The output equals the case's `expected`   | `output-equals`                        | nothing                                      |
| The output contains the case's `expected` | `output-contains`                      | nothing                                      |
| The output has the right JSON shape       | `output-schema`                        | `--json-schema` or `--json-schema-file`      |
| The agent called a tool                   | [`tool-called`](#tool-calls)           | `--tool`                                     |
| The agent called tools in a given order   | [`tool-order`](#tool-calls)            | `--order`, once per call                     |
| No tool call failed                       | [`no-tool-errors`](#tool-calls)        | nothing                                      |
| The trace has a certain span              | [`trace-span`](#tool-calls)            | nothing                                      |
| A model agrees that the answer is good    | [`judge-rubric`](#grade-with-a-model)  | `--model`, and `--rubric` or `--rubric-file` |
| Anything your own script decides          | [`command`](#grade-with-your-own-code) | `--argv-json`                                |
| Anything your own service decides         | [`http`](#grade-with-an-http-service)  | `--url`                                      |

`tasdiq help metric add` describes every preset. With `--output json`, the presets are in
`result.command.presets`, with their inputs and the definition they write.

## Add and attach a metric

```sh
tasdiq metric add exact --preset output-equals
tasdiq test edit faq --add-metric exact
```

A new test takes `--metric <id>`, once per metric. For the first two presets,
`tasdiq test add <id> --check output-equals` creates and attaches the metric in one step.

By default, `output-equals` and `output-contains` compare the output with each case's own `expected`. A
case without `expected` then fails. In a [story](./tests-and-datasets.md#stories), each turn is compared
with its own `expected`. `--value '"approved"'` compares every case with one fixed JSON value, and
`--value-from '$.input.answer'` with another field. `--path '$.output.answer'` grades one field of the
output.

`output-contains` looks for text inside text, or for one equal element inside a list.

## Tool calls

The tool presets read the [trace](../specs/trace-schema.md) that the agent returns with its output. A
call counts only when its span has:

- `kind: "tool"`,
- the tool's name in the attribute `gen_ai.tool.name`,
- `start_time`, which decides the order.

This agent reports two calls:

```sh
cat > tool-agent.mjs <<'EOF'
import { readFileSync } from 'node:fs';

const { input } = JSON.parse(readFileSync(0, 'utf8'));

const toolSpan = (id, name, second, args) => ({
  span_id: id,
  parent_span_id: null,
  name: `tool.${name}`,
  kind: 'tool',
  start_time: `2026-01-01T00:00:0${second}.000Z`,
  end_time: `2026-01-01T00:00:0${second}.500Z`,
  status: { code: 'ok' },
  attributes: {
    'gen_ai.tool.name': name,
    'gen_ai.tool.call.arguments': JSON.stringify(args),
  },
});

const reply = {
  protocol: 'tasdiq.agent-invocation',
  output: `Refunded order ${input}.`,
  trace: {
    schema: 'tasdiq.trace',
    trace_id: 'trace-1',
    spans: [
      toolSpan('s1', 'lookup_order', 1, { order: input }),
      toolSpan('s2', 'refund', 2, { order: input, amount: 20 }),
    ],
  },
};

process.stdout.write(JSON.stringify(reply));
EOF
tasdiq agent add tool-agent --argv-json '["node","tool-agent.mjs"]' --trace
tasdiq metric add lookup-then-refund --preset tool-order --order lookup_order --order refund
tasdiq metric add refunds-20 --preset tool-called --tool refund --count 1 --arg-equals '$.amount=20'
tasdiq metric add clean-tools --preset no-tool-errors
tasdiq test add refund-tools --agent tool-agent --metric lookup-then-refund \
  --metric refunds-20 --metric clean-tools
tasdiq test case add refund-tools order-7 --input '"7"'
tasdiq eval run refund-tools
```

- `tool-order` compares the complete list of tool calls. An extra call, or a repeated one, fails it.
  `--order` takes the names in `gen_ai.tool.name`, not the names of the spans.
- `tool-called` also takes `--tool-status ok` or `error`, `--arg-contains` and `--arg-exists`. A path
  such as `$.amount` starts at the arguments of the call. At least one call must match every argument
  check. Tasdiq reads the arguments from `gen_ai.tool.call.arguments` as JSON text, or from the span's
  `input` when that attribute is missing.
- `trace-span` matches any span with `--span-kind`, `--span-name`, `--span-status`,
  `--attribute 'name=json'`, `--count` and `--order`.

Without a trace, all of them fail with a reason that says so. `--trace` on the agent only declares that
it returns one. If your agent already exports OpenTelemetry data, `tasdiq trace convert export.json`
[shows it as an Tasdiq trace](../specs/trace-schema.md#convert-opentelemetry-data).

## Grade with a model

```sh
tasdiq metric add helpful --preset judge-rubric --model anthropic/claude-haiku-5-5 \
  --rubric 'Pass when the answer is correct and polite. Fail when it invents a policy.' \
  --threshold 0.7
```

The model is `anthropic/<model>` or `openai/<model>`. Set the key of that provider, `ANTHROPIC_API_KEY`
or `OPENAI_API_KEY`, where you run Tasdiq. Without it, every case ends in the error
`missing_credentials: ANTHROPIC_API_KEY is not set.` and the run exits 4. Adding the metric needs no key.

The judge returns a score from 0 to 1. `--threshold` is the lowest score that passes, 0.8 by default. The
judge sees the input, the output, `expected`, the earlier turns of a story and a summary of the trace.

Tasdiq [reuses a stored answer](../concepts/eval-lifecycle.md#reuse-of-judge-answers) when the output, the
rubric and the model did not change.
[Environment variables](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#cli-and-model-providers)
explains how to use a compatible gateway.

## Grade with your own code

Tasdiq starts the command once per case, writes a JSON request to stdin and reads a JSON result from
stdout:

```sh
cat > score.mjs <<'EOF'
import { readFileSync } from 'node:fs';

const { case: row, output } = JSON.parse(readFileSync(0, 'utf8'));
const limit = 200;
const shortEnough = output.length <= limit;
const correct = row.expected === undefined || output.includes(row.expected);

console.log(
  JSON.stringify({
    score: (Number(shortEnough) + Number(correct)) / 2,
    pass: shortEnough && correct,
    rationale: `${output.length} of ${limit} characters, correct: ${correct}`,
  }),
);
EOF
tasdiq metric add short-and-correct --preset command --argv-json '["node","score.mjs"]' --timeout 30s
tasdiq test edit faq --add-metric short-and-correct
```

- The request has `case` (`id`, `input`, and `expected`, `params` and `story` when they exist), `output`,
  `trace`, `artifacts` and `artifact_dir`. When a case has no `expected`, the field is missing. It is not
  `null`.
- The result needs `score`, any finite number, and `pass`. `rationale` and `details` are optional and
  appear in `show case`.
- A crash, invalid output or a timeout is an error: the case could not be graded, and the run exits 4.
- `--cwd` sets the folder, and `--env` and `--env-literal` pass
  [variables](./agents.md#variables-secrets-and-settings).

The [metric contract](../specs/metric-contract.md) has the full request.

## Grade with an HTTP service

```sh
tasdiq metric add remote-score --preset http --url https://metrics.example.com/score \
  --header-env Authorization=METRIC_TOKEN \
  --score-pointer /score --pass-pointer /pass --rationale-pointer /rationale
```

Tasdiq sends the same request as the JSON body. The pointers say where the result is in the response.
`--score-pointer /score` and `--pass-pointer /pass` are the defaults. More options:
`--details-pointer`, `--corrections-pointer` for [stories](./tests-and-datasets.md#stories),
`--http-method`, `--query-env`, `--timeout`, and `--body-json` to send another body.

## Write an assertion

For a check that no preset covers, pass the assertion as JSON. Repeat the flag to require several. The
score is the share that passed:

```sh
tasdiq metric add polite-refund \
  --assert-json '{"contains":{"path":"$.output","value":"refund"}}' \
  --assert-json '{"not":{"regex":{"path":"$.output","pattern":"\\bcannot\\b","flags":"i"}}}'
```

The checks are `equals`, `contains`, `regex`, `json_schema`, `threshold`, `exists`, `tool_calls`,
`spans`, `all`, `any` and `not`. The [metric contract](../specs/metric-contract.md#assertions-kind-assertion)
explains each one.

Some have a flag: `--path` with `--pattern` and `--flags`, or with `--lt`, `--lte`, `--gt` or `--gte` for a
number. `--path` alone checks that the field exists.

## Try a metric without an agent

```sh
cat > fixture.json <<'EOF'
{
  "schema": "tasdiq.metric-test-fixture",
  "case": { "id": "refund", "input": "How long?", "expected": "5 days" },
  "output": "Refunds take 5 days.",
  "trace": null,
  "expected_pass": true
}
EOF
tasdiq metric test short-and-correct --fixture fixture.json
```

When the metric does not return `expected_pass`, the command exits 1 and shows what the metric saw. In
JSON, `ok` is `true` and `result` has `matched: false`, `expected_pass`, `actual_pass` and the
`evaluation`. When the metric itself fails, the command exits 4. `trace` may hold an `tasdiq.trace` document, and `artifacts` a list of
[inline artifacts](../specs/agent-contract.md#artifacts).

## Which metrics see secrets

Assertion, command and HTTP metrics grade the original output. If the agent repeats a secret, they see
it. Tasdiq hides it only in what it stores.

A judge prompt goes to a model provider. Tasdiq first replaces the secrets of the run with `[REDACTED]`:
every value that an agent, a turn writer or a metric of the run reads through `--env`, `--header-env` or
`--query-env`. The same applies to a model that writes story turns. A field that only has a sensitive
name, such as `token`, still reaches the provider with its value. A value shorter than 8 characters is
replaced wherever it stands as a whole word, so bind only secrets this way.

## Replace, rename, import and remove

```sh
tasdiq metric add exact --preset output-contains --replace
tasdiq metric rename exact contains-answer
tasdiq metric remove contains-answer --detach --yes
```

`--replace` resets every field you leave out and keeps the tests that use the metric. `remove` refuses a
metric that a test uses. `--detach` removes it from those tests first.

`tasdiq metric import ./metric.json --type json --as <id>` reads a complete metric file, or stdin with `-`.
For a judge score outside 0 to 1, write the metric file yourself. `--name` sets a display name, in `add` and
in `import`.

Next: [run the test](./eval-runs.md).
