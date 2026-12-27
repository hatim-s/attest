# TypeScript integration

`@tasdiq/contracts` has the types and the validation for an agent that writes the
[native envelope](../cli/agents.md#the-native-envelope) itself. `@tasdiq/cli` can also run inside your own
program. If you only want to test a Node function, [`runAgent`](./native.md#use-a-node-function) is shorter.

The packages are not on npm yet. In the source checkout, build them:

```sh
bun run release:pack
```

Then, in your project, install all archives with the path of your checkout. They go together, because each
package needs the others in the same version:

```sh
npm install -D /path/to/tasdiq/dist/release/tasdiq-*.tgz
```

`npx tasdiq` then runs the installed command. The packages are ES modules and need Node.js 22.15 through
22.x, Node.js 23.4 or newer, or Bun 1.4 or newer.

## Write a native agent

Save this as `agent.ts`:

```typescript
import { agentRequestSchema, parseWithSchemaSync, type AgentResponse } from '@tasdiq/contracts';

/** Reads one invocation and returns its input as the agent output. */
async function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;

  // stdin is untyped input; validate it once at the protocol boundary.
  const request = parseWithSchemaSync(agentRequestSchema, JSON.parse(input));
  const response = {
    protocol: 'tasdiq.agent-invocation',
    output: request.input,
  } satisfies AgentResponse;

  process.stdout.write(JSON.stringify(response));
}

await main();
```

In a folder with an Tasdiq project, add it and call it once:

```bash
npx tasdiq agent add typed --argv-json '["bun","./agent.ts"]' --timeout 5s --output json
npx tasdiq agent test typed --input '"hello"' --output json
```

Bun runs the TypeScript file. With Node, compile it first and add the JavaScript file.

Write logs to stderr, because stdout must hold only the reply. Tasdiq starts one process per case and closes
stdin after the request. [Native agents](./native.md) shows how to report an error, and the
[agent contract](../specs/agent-contract.md) has the fields for traces, artifacts and state.

## Call the CLI from an application

`runCli` takes the arguments of a command and returns its exit code:

```typescript
import { runCli } from '@tasdiq/cli';

const exitCode = await runCli(['project', 'validate', '--output', 'json'], {
  workingDirectory: process.cwd(),
  io: {
    output: (document) => process.stdout.write(`${document}\n`),
    error: (message) => process.stderr.write(`${message}\n`),
  },
});

process.exitCode = exitCode;
```

You can also start the `tasdiq` command as a process and read its stdout. Both print the same
[JSON documents](../cli/index.md#machine-output). A run with failing cases returns exit code 1 with
`ok: true`, so do not treat every exit code above 0 as broken output.

The TypeScript APIs can change between alpha versions. Install the same version of every package.
