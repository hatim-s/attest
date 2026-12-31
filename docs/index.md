# Tasdiq documentation

Tasdiq tests AI agents from the command line. You connect an agent, give it cases with expected answers,
run them, and compare the runs.

## Start here

Read these in order. After the first four you have a graded run of your own agent.

1. [Install](../README.md#install) gives you the `tasdiq` command from npm.
2. [Quickstart](./quickstart.md) takes you from an empty folder to a failure, a fix and a comparison.
3. [Connect your agent](./cli/agents.md) has one working example for each kind of agent.
4. [Write tests](./cli/tests-and-datasets.md) covers cases, files, datasets and multi-turn stories.
   [Choose metrics](./cli/metrics.md) covers how answers are graded.
5. [Run an evaluation](./cli/eval-runs.md) covers which cases to run, limits and the result.
6. [Read a failure](./cli/read-a-failure.md) tells you why a case failed and what to fix.
7. [Compare runs](./cli/compare-runs.md) shows what changed between two runs or two agents.
8. [Run in CI](./cli/ci.md) has a complete GitHub Actions job.

## For coding agents

[llms.txt](../llms.txt) says which page answers which question. The installed command describes itself:

```sh
tasdiq help --output json
tasdiq help agent add --output json
tasdiq schema print tasdiq.command-request --output json
tasdiq errors --output json
```

[Machine output](./cli/index.md#machine-output) explains the JSON that every command prints.

## More about the CLI

- [Command reference](./cli/index.md): every command, shared options, and editing files by hand
- [Dashboard](./cli/dashboard.md): look at runs in a browser
- [Cloud commands](./cli/cloud.md): share runs in a hosted dashboard

## Integrations

- [Native agents](./integrations/native.md): Node and Python agents that speak Tasdiq's own format
- [Command-line programs](./integrations/cli-processes.md): long-lived processes and background services
- [cURL and HTTP](./integrations/curl-and-http.md): mapping, credentials and network rules
- [Polling and streams](./integrations/polling-and-streams.md): jobs you ask for later, SSE and NDJSON
- [Callbacks](./integrations/callbacks.md): agents that post their answer when they are done
- [WebSockets](./integrations/websockets.md)
- [Tasdiq client](./integrations/tasdiq-client.md): a callback runner, with a handler for Pi
- [TypeScript](./integrations/typescript.md): typed agents, and the CLI inside your own program

## How it works

- [Resource model](./concepts/resource-model.md): the files of a project and how they refer to each other
- [Evaluation lifecycle](./concepts/eval-lifecycle.md): what happens during a run, hooks and worker folders

## Reference

- [Errors](./reference/errors.md) and [exit codes](./reference/exit-codes.md)
- [Schemas](./reference/schemas.md) and [file layout](./reference/file-layout.md)
- [Environment variables](https://github.com/hatim-s/attest/blob/main/docs/ENV.md)
- [Agent contract](./specs/agent-contract.md), [metric contract](./specs/metric-contract.md),
  [trace schema](./specs/trace-schema.md) and [run bundle](./specs/run-bundle.md)
- [Telemetry](./TELEMETRY.md): Tasdiq sends none

## Contributors

[CONTRIBUTING.md](https://github.com/hatim-s/attest/blob/main/CONTRIBUTING.md) has the setup and links to the
architecture, testing and release guides.
