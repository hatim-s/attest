# Tasdiq CLI

Tasdiq is a local CLI for testing AI agents against datasets and metrics. It records evaluation runs so you can inspect failures and compare results over time.

Requires Node.js 22.15 through 22.x or Node.js 23.4 or newer. In a new project, install the alpha package.

```sh
npm install -D @tasdiq/cli@alpha
```

## Quickstart

From that directory, create an agent that echoes its input and run an evaluation.

```sh
cat > agent.mjs <<'AGENT'
let input = '';
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
console.log(JSON.stringify({ protocol: 'tasdiq.agent-invocation', output: request.input }));
AGENT
printf '%s\n' '{"id":"refund","input":"refund policy","expected":"refund policy"}' > cases.jsonl
npx tasdiq project init . --name demo --non-interactive
npx tasdiq agent add echo --argv-json '["node","./agent.mjs"]' --timeout 5s
npx tasdiq metric add exact --preset output-equals
npx tasdiq test add smoke --agent echo --metric exact
npx tasdiq test case import smoke ./cases.jsonl
npx tasdiq eval run smoke
```

The evaluation should print `Result: PASS`. Follow the [evaluation quickstart](https://github.com/hatim-s/attest/blob/main/docs/quickstart.md) for the JSON output, generated files, and ways to inspect your run. See the [CLI guide](https://github.com/hatim-s/attest/blob/main/docs/cli/index.md) for commands and [GitHub issues](https://github.com/hatim-s/attest/issues) to report a problem.

The installed package includes the documentation map at `node_modules/@tasdiq/cli/llms.txt` and the user guides at `node_modules/@tasdiq/cli/docs/index.md`.
