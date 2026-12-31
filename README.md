# Tasdiq

Tasdiq is a command-line tool for testing AI agents. You connect an agent, give it cases with
expected answers, and run them. Tasdiq grades every answer, keeps each run on your machine, and
shows which cases changed between two runs.

It works with an agent you start as a command, call over HTTP, or write as a Node function. The
agent can be in any language.

This is an alpha. Commands and TypeScript APIs may change between versions. CI tests macOS and
Linux. Windows is not supported yet.

## Install

You need Node.js 22.15 through 22.x, or 23.4 and newer.

```bash
npm install -g @tasdiq/cli
tasdiq --version
```

The last line prints the version. `tasdiq` now works in every folder and every new shell.

To pin the version in a project, run `npm install -D @tasdiq/cli` there and use `npx tasdiq` in place of
`tasdiq`. For CI, see [Run in CI](docs/cli/ci.md). The package is `@tasdiq/cli`. The npm name `tasdiq` is not ours, so do not install it.

To build from source, see [CONTRIBUTING.md](CONTRIBUTING.md#use-your-build-outside-the-checkout).

## First run

Follow the [quickstart](docs/quickstart.md). In about five minutes you run a small bot, see one
case fail, fix it and compare the two runs. It needs no API key and no network.

## Next steps

Read these in order:

1. [Quickstart](docs/quickstart.md)
2. [Connect your agent](docs/cli/agents.md)
3. Write tests: [cases and datasets](docs/cli/tests-and-datasets.md), then [metrics](docs/cli/metrics.md)
4. [Run an evaluation](docs/cli/eval-runs.md)
5. [Read a failure](docs/cli/read-a-failure.md)
6. [Compare runs](docs/cli/compare-runs.md)
7. [Run in CI](docs/cli/ci.md)

The [documentation index](docs/index.md) lists every other page. [llms.txt](llms.txt) is the same
map for coding agents.

## Your files and your data

Commit `tasdiq.project.json` and the `tasdiq/` folder. They hold your agents, tests and metrics.
Runs are stored in `.tasdiq/runs.db`. Tasdiq makes git ignore `.tasdiq/`, because runs contain agent
inputs and outputs.

Results stay on your machine unless you [upload them](docs/cli/cloud.md). HTTP agents and model
judges call the services you configure. Tasdiq [sends no telemetry](docs/TELEMETRY.md).

`tasdiq eval run` starts the commands a project defines. Read [SECURITY.md](SECURITY.md) before you
run a project you did not write, use the dashboard on a shared machine, or send someone a report.

## Packages

| Package             | What it does                                                                      |
| ------------------- | --------------------------------------------------------------------------------- |
| `@tasdiq/cli`       | The `tasdiq` command.                                                             |
| `@tasdiq/client`    | [Helpers for agents](docs/integrations/native.md#use-a-node-function) in Node.js. |
| `@tasdiq/contracts` | Schemas and types for agent, metric, trace, project and CLI documents.            |
| `@tasdiq/schemas`   | The same contracts as JSON Schema files.                                          |
| `@tasdiq/core`      | Run records, comparisons, case selection and trace conversion.                    |
| `@tasdiq/executor`  | Calls agents over processes, HTTP, streams, WebSockets and sandboxes.             |
| `@tasdiq/runtime`   | Evaluates metrics and schedules runs.                                             |
| `@tasdiq/local`     | Project files, the SQLite run store and the dashboard server.                     |
| `@tasdiq/api`       | The read and run control API, its server and its client.                          |
| `@tasdiq/web`       | The dashboard, built into the CLI.                                                |

## Contribute

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and the required checks. To report a problem, open
an [issue](https://github.com/hatim-s/attest/issues) with the Tasdiq version, your OS, the command,
the exit code and a small input that shows it. Remove secrets first. Report a vulnerability
[privately](SECURITY.md#report-a-vulnerability).

Licensed under [Apache-2.0](LICENSE).
