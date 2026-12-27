# Quickstart

You connect a small bot, run two cases, see one fail, fix the bot and compare the runs. It takes
about five minutes and needs no API key and no network.

First [install Attest](../README.md#install). Then use the same terminal and paste the blocks in
order.

## 1. Create a bot and two cases

```bash
ATTEST_DEMO="$(mktemp -d "${TMPDIR:-/tmp}/attest-quickstart.XXXXXX")"
cd "$ATTEST_DEMO"

cat > bot.mjs <<'EOF'
const question = process.argv[2].toLowerCase();

if (question.includes('refund')) console.log('Refunds take 5 days.');
else console.log('Sorry, I do not know.');
EOF

cat > cases.jsonl <<'EOF'
{"id":"refund","input":"How long does a refund take?","expected":"5 days"}
{"id":"shipping","input":"Where do you ship?","expected":"Europe"}
EOF
```

The bot takes the question as an argument and prints the answer. Each line of `cases.jsonl` is one
case. If your own file is a CSV or uses other names than `input` and `expected`, see
[import CSV and other shapes](./cli/tests-and-datasets.md#import-csv-and-other-shapes).

## 2. Connect the bot

```bash
attest init . --name quickstart
attest agent add bot --stdout text --argv-json '["node","bot.mjs","{{input}}"]'
attest agent test bot --input 'How long does a refund take?'
```

`{{input}}` is replaced with the input of each case. `agent test` calls the bot once and grades
nothing. It should print `Refunds take 5 days.`

## 3. Add a test and run it

```bash
attest test add faq --agent bot --cases cases.jsonl --check output-contains
attest eval run faq
```

`--check output-contains` passes a case when the answer contains its `expected` text. The second
case fails, so the command exits 1:

```text
Failing cases:
  FAIL   faq/shipping  [output-contains 0]  output-contains failed: "Sorry, I do not know." does not contain "Europe"
         input: Where do you ship?
...
Result: FAIL (exit 1)
```

## 4. Read the failure

```bash
attest show case shipping
```

This prints the input, the output, the expected value and the reason. The bot answered
`Sorry, I do not know.` and the case expects `Europe`.

## 5. Fix the bot and compare

```bash
cat > bot.mjs <<'EOF'
const question = process.argv[2].toLowerCase();

if (question.includes('refund')) console.log('Refunds take 5 days.');
else if (question.includes('ship')) console.log('We ship to all of Europe.');
else console.log('Sorry, I do not know.');
EOF

attest eval run faq --baseline latest
```

`--baseline latest` compares the new run with the one before it:

```text
Compared with 01ARZ3NDEKTSV4RRFFQ69G5FAV: 0 regressed, 1 fixed
Result: PASS (exit 0)
```

## 6. Look at the results

```bash
attest list runs
attest show run latest --cases all
attest web
```

`attest web` opens a local dashboard with both runs. Stop it with Ctrl+C.

## What you have now

```text
attest.project.json                the project and a hash of each file below
attest/agents/bot.json             how to call the bot
attest/metrics/output-contains.json  the check
attest/tests/faq.json              the test and its two cases
.attest/runs.db                    the runs, ignored by git
```

In a real project, commit the first four. To clean up this one, run
`attest project unregister "$ATTEST_DEMO"` and delete the folder.

## For scripts and coding agents

Every command takes `--output json` and then prints one JSON document and never asks a question.
Check `error.code` when `ok` is `false`. A run that finishes with failing cases has `ok: true`,
`result.verdict: "fail"` and exit code 1. See the
[machine output contract](./cli/index.md#machine-output).

Next: [connect your own agent](./cli/agents.md). With many cases, you can
[run only some of them](./cli/eval-runs.md#choose-cases).
