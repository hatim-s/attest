# Metric contract: `tasdiq.metric-evaluation`

A metric resource in `tasdiq/metrics/<id>.json` has a `definition.kind` of `assertion`, `judge`,
`exec`, or `http`. Every kind produces the same result shape, so reports and diffs read them the
same way. The [metric guide](../cli/metrics.md) owns authoring commands and presets.

## Result shape

```json
{
  "score": 1,
  "pass": true,
  "rationale": "Answer names Paris and cites the expected source.",
  "details": { "matched": ["$.output"] }
}
```

| Field         | Type    | Required | Notes                                                    |
| ------------- | ------- | -------- | -------------------------------------------------------- |
| `score`       | number  | yes      | Usually 0 to 1. Any finite number is allowed.            |
| `pass`        | boolean | yes      | The verdict used by diffs and exit codes.                |
| `rationale`   | string  | no       | Human-readable justification. Judges always set it.      |
| `details`     | JSON    | no       | Structured evidence such as matched paths or sub-scores. |
| `corrections` | array   | no       | Instructions to carry into the next story turn.          |

For [stories](../cli/tests-and-datasets.md#stories), executable metrics receive the effective
`case.input`, the current `case.expected` when supplied, and `case.story` with `turn_id`, `turn_index`
and the prior `history`. Each transcript entry contains `turn_id`, `input` and `output`.
The output, trace and artifacts belong to that invocation. A metric can ask for corrections by
returning `corrections`, an array of objects with nonblank string fields `id` and
`instruction`. Only include instructions safe to send to the agent or turn writer. A malformed correction makes the metric result an error.
Emit each unresolved requirement again until the agent satisfies it.

## Assertions (`kind: assertion`)

Assertions run in-process. A metric holds a non-empty list of checks. It passes when every check
holds, and its score is the fraction of checks that passed.

Paths start at `$`, the evaluation document `{ input, output, expected, trace }`. They support dot
fields and `[n]` indexes only. Wildcards, filters, and recursive descent are rejected.
Assertions can read earlier outputs at paths such as `$.story.history[0].output`.

The checks are `equals`, `contains` (string or array containment), `regex`, `json_schema`
(Draft 2020-12), `threshold` (`lt`, `lte`, `gt`, `gte` on numbers), `exists`, `tool_calls`,
`spans`, and the combinators `all`, `any`, and `not`. `regex` takes `{ path, pattern, flags? }` in
JavaScript `RegExp` syntax, so inline modifiers such as `(?i)` are invalid. Use `"flags": "i"`.
A `regex` target longer than 64 KiB fails the check without running the pattern. Combinator
arrays, argument matcher arrays, and the assertion list must be non-empty.

`equals` and `contains` take a `path` and exactly one of `value`, a JSON literal, or `value_from`, a
path in the same evaluation document such as `$.expected`. When `value_from` points at nothing, the
check fails. Tool argument matchers accept only a literal `value`.

`tool_calls` looks only at spans with `kind: "tool"`. `name` matches the `gen_ai.tool.name` attribute,
falling back to the span name. `status` and exact `count` apply to the matching calls. `order` sorts the
calls by `start_time` and compares the complete list of names, so an extra call fails the check. The
[metric guide](../cli/metrics.md#tool-calls) has a complete example.
`arguments` requires at least one matching call whose `gen_ai.tool.call.arguments` JSON satisfies
every `equals`, `contains`, and `exists` matcher. When that attribute is absent, the span's
structured `input` is used.

`spans.filter` selects by `kind`, span `name`, `status`, and a partial exact attribute map. A filter
alone requires at least one match. `count` and chronological `order` apply to the filtered spans.
Missing or malformed trace evidence fails the assertion. It does not raise a metric error.

## Judges (`kind: judge`)

When earlier turns exist, the judge prompt includes a Conversation so far section with their
inputs and outputs.

A judge sends a rubric to an LLM. The model uses `provider/model` form, where the provider is
`anthropic` or `openai`. The provider SDK reads `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` from the
environment. Without the key of the provider in use, the metric ends in a `missing_credentials` error. Keys
never appear in project files or run records.

`pass` is `score >= threshold`. `--threshold` defaults to 0.8. A test can set another threshold for the
metric, and a case can override it with `metric_overrides`.

- The judge sees `input`, `output`, `expected`, and a trace summary when a trace exists. It never
  sees other cases.
- The run records the full judge request (model, prompt, parameters) and the raw response.
- An identical request to the same model gets the
  [stored answer](../concepts/eval-lifecycle.md#reuse-of-judge-answers), also in later runs.
- Provider errors and unparseable responses are metric errors, distinct from `pass: false`.
- A case runs up to 4 judge and HTTP metrics at once, so a run can have its concurrency limit
  times 4 provider calls in flight. The judge does not retry a rate-limit response. It becomes a
  metric error, so the case ends in an error and the run exits 4.

## Executable metrics (`kind: exec` and `kind: http`)

Executable metrics run your scoring code. The runner sends this request body:

```json
{
  "protocol": "tasdiq.metric-evaluation",
  "case": { "id": "greeting", "input": {}, "expected": {}, "params": {} },
  "output": "the agent's output",
  "trace": { "schema": "tasdiq.trace", "trace_id": "trace-1", "spans": [] },
  "artifacts": [
    {
      "kind": "inline",
      "path": "src/answer.ts",
      "media_type": "text/typescript",
      "encoding": "utf8",
      "content": "export const answer = 42;\n"
    }
  ],
  "artifact_dir": "/tmp/tasdiq-metric-Xc81qa"
}
```

| Field when absent | What the metric receives                                  |
| ----------------- | --------------------------------------------------------- |
| `case.expected`   | The field is missing, not `null`. `null` is a real value. |
| `case.params`     | The field is missing.                                     |
| `case.story`      | The field is missing, because the case has no turns.      |
| `trace`           | `null`, when the agent returned none.                     |
| `artifacts`       | `[]`.                                                     |

Ignore unknown request fields.

`artifacts` holds the agent's [inline artifacts](./agent-contract.md#artifacts). `artifact_dir` is the absolute directory where a command metric finds the same
artifacts as files, each at `<artifact_dir>/<path>`. It is `null` for HTTP metrics, which get the
artifacts only in the body. For a local command metric the directory is temporary and is removed
once the metric finishes. A sandboxed command metric gets a path inside the sandbox workspace.

A command metric (`kind: exec`) runs once per case. It reads the request on stdin and must write
one [result](#result-shape) on stdout. A non-zero exit, malformed output, or timeout is a metric
error.

```bash
tasdiq metric add scorer --preset command --argv-json '["node","./score.mjs"]' --timeout 30s --output json
```

```json
{
  "definition": { "argv": ["node", "./score.mjs"], "kind": "exec", "timeout_ms": 30000 },
  "id": "scorer",
  "name": "scorer",
  "schema": "tasdiq.metric"
}
```

An HTTP metric (`kind: http`) sends the request as the JSON body. JSON pointers read `score` and
`pass` from the response. `rationale_pointer` and `details_pointer` are optional.
Set `corrections_pointer` to read story corrections from an array of `{id, instruction}` objects.
Without this pointer, Tasdiq ignores corrections in the HTTP response.
Each case sends up to 4 judge and HTTP metric requests at once, so your endpoint can receive the
run's concurrency limit times 4 requests at once. A rate-limit or other error response is a metric
error.

```bash
tasdiq metric add remote --preset http --url https://metrics.example.com/score \
  --score-pointer /score --pass-pointer /pass --output json
```

```json
{
  "definition": {
    "extraction": { "pass_pointer": "/pass", "score_pointer": "/score" },
    "kind": "http",
    "request": { "method": "POST", "url": "https://metrics.example.com/score" }
  },
  "id": "remote",
  "name": "remote",
  "schema": "tasdiq.metric"
}
```

Neither kind has a threshold. Your code decides `pass`.

## Errors and failures

`pass: false` is a result: the case fails and the run exits 1. A metric error (crash, timeout, malformed
output, provider failure) means that the metric could not be evaluated. The case then gets the verdict
`error` instead of a failing score, even when its other metrics passed, and the run exits 4.
