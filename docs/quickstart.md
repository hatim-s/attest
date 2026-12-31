# Quickstart

You connect a small bot, run two cases, see one fail, fix the bot and compare the runs. It takes
about five minutes and needs no API key and no network.

First install Tasdiq with `npm install -g @tasdiq/cli`. The [install section](../README.md#install) lists
the Node.js versions it needs. Then paste the blocks in order, in one terminal.

The quickstart works in a temporary folder, so it needs the global install. A version that you
installed in one project does not work there.

## 1. Create a bot and two cases

```bash
TASDIQ_DEMO="$(mktemp -d "${TMPDIR:-/tmp}/tasdiq-quickstart.XXXXXX")"
cd "$TASDIQ_DEMO"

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
tasdiq init . --name quickstart
tasdiq agent add bot --stdout text --argv-json '["node","bot.mjs","{{input}}"]'
tasdiq agent test bot --input 'How long does a refund take?'
```

`{{input}}` is replaced with the input of each case. `agent test` calls the bot once and grades
nothing. It should print `Refunds take 5 days.`

## 3. Add a test and run it

```bash
tasdiq test add faq --agent bot --cases cases.jsonl --check output-contains
tasdiq eval run faq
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
tasdiq show case shipping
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

tasdiq eval run faq --baseline latest
```

`--baseline latest` compares the new run with the one before it:

```text
Compared with 01ARZ3NDEKTSV4RRFFQ69G5FAV: 0 regressed, 1 fixed
Result: PASS (exit 0)
```

## 6. Look at the results

```bash
tasdiq list runs
tasdiq show run latest --cases all
tasdiq web
```

`tasdiq web` opens a local dashboard with both runs. Stop it with Ctrl+C.

## What you have now

```text
bot.mjs                            the bot that the tests start
tasdiq.project.json                the project and a hash of each file below
tasdiq/agents/bot.json             how to call the bot
tasdiq/metrics/output-contains.json  the check
tasdiq/tests/faq.json              the test and its two cases
.tasdiq/runs.db                    the runs, ignored by git
```

In a real project, commit everything except `.tasdiq/`. The files in `tasdiq/` only say how to start your agent,
so whoever runs the tests also needs its code and packages. To clean up this project, run
`tasdiq project unregister "$TASDIQ_DEMO"` and delete the folder.

## For scripts and coding agents

Every command takes `--output json` and then prints one JSON document and never asks a question.
Check `error.code` when `ok` is `false`. A run that finishes with failing cases has `ok: true`,
`result.verdict: "fail"` and exit code 1. See the
[machine output contract](./cli/index.md#machine-output).

Next: [connect your own agent](./cli/agents.md). With many cases, you can
[run only some of them](./cli/eval-runs.md#choose-cases).
