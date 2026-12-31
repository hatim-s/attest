# Tasdiq CLI

Tasdiq is a local CLI for testing AI agents against datasets and metrics. It records evaluation runs so you can inspect failures and compare results over time.

This is an alpha. Commands and TypeScript APIs may change between versions.

## Install

You need Node.js 22.15 through 22.x, or 23.4 and newer.

```sh
npm install -g @tasdiq/cli
```

`tasdiq` then works in every folder. To pin the version in a project instead, install it there and call
`npx tasdiq`:

```sh
npm install -D @tasdiq/cli
```

## Quickstart

In a project with that local install, create an agent that echoes its input and run an evaluation. With the
global install, leave out `npx`.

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

The evaluation should print `Result: PASS`. The [evaluation quickstart](https://github.com/hatim-s/attest/blob/main/docs/quickstart.md) needs the global install. Follow it for the JSON output, generated files, and ways to inspect your run. See the [CLI guide](https://github.com/hatim-s/attest/blob/main/docs/cli/index.md) for commands and [GitHub issues](https://github.com/hatim-s/attest/issues) to report a problem.

The installed package includes the documentation map at `node_modules/@tasdiq/cli/llms.txt` and the user guides at `node_modules/@tasdiq/cli/docs/index.md`.
