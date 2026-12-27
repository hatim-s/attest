# Attest documentation

Attest is a local-first CLI for defining agents, test cases, datasets, and metrics, then
recording reproducible evaluation runs. Start with the journey you need:

- [Connect an agent](./cli/agents.md) — register and probe native, HTTP, process, stream,
  or WebSocket transports.
- [Import tests](./cli/tests-and-datasets.md) — add direct cases or import reusable JSON,
  JSONL, and CSV datasets.
- [Write a metric](./cli/metrics.md) — create assertions, judge metrics, or executable
  metrics.
- [Run an evaluation](./cli/eval-runs.md) — execute tests and consume JSON or JSONL
  results.
- [Debug a failure](./reference/errors.md) — identify a stable error code, exit code, and
  repair command.

For a complete local journey, follow the [five-minute quickstart](./quickstart.md).
For installation and alpha package setup, start with the [README](../README.md).

## Choose a reading path

### Human operators

1. Run the [quickstart](./quickstart.md).
2. Learn how authored files relate in the [resource model](./concepts/resource-model.md).
3. Follow an execution through the [evaluation lifecycle](./concepts/eval-lifecycle.md).
4. Use the [CLI guide](./cli/index.md) to choose the next command.

### Coding agents

1. Discover commands with `attest help --output json` or a narrower command such as
   `attest help agent add --output json`.
2. Read the request shape with
   `attest schema print attest.command-request --output json`.
3. Read machine-repairable failures with `attest errors --output json` and the
   [error catalog](./reference/errors.md).
4. Use `--output json` for one `attest.cli-result` document or `--output jsonl` for
   an `attest.cli-event` stream when a command supports streaming.
5. Send mutations with `--if-project-hash <sha256>` when another actor may edit the
   project concurrently.

The compact [llms.txt](../llms.txt) file is the context-limited map of canonical pages,
schemas, and protocol specifications.

## Core concepts

- [Resource model](./concepts/resource-model.md): the manifest, resource identities,
  references, canonical files, and generated schemas.
- [Evaluation lifecycle](./concepts/eval-lifecycle.md): selection, immutable snapshots,
  agent invocation, metric evaluation, persistence, and output modes.

## CLI guides

The [CLI index](./cli/index.md) maps every workflow to its canonical guide:

- [Agents](./cli/agents.md)
- [Tests and datasets](./cli/tests-and-datasets.md)
- [Metrics](./cli/metrics.md)
- [Evaluation runs](./cli/eval-runs.md)
- [Cloud commands](./cli/cloud.md)

## Integration guides

- [Native agents](./integrations/native.md)
- [TypeScript integration](./integrations/typescript.md)
- [cURL and HTTP](./integrations/curl-and-http.md)
- [Managed CLI processes](./integrations/cli-processes.md)
- [Polling and streams](./integrations/polling-and-streams.md)
- [Callbacks](./integrations/callbacks.md)
- [WebSockets](./integrations/websockets.md)
- [Attest client and Pi runner](./integrations/attest-client.md)

All transports normalize to the same
[`attest.agent-invocation`](./specs/agent-contract.md) runner boundary.

## Reference

- [Schemas](./reference/schemas.md) — schema ids, generated files, and discovery commands.
- [Errors](./reference/errors.md) — stable error meanings, retryability, and repairs.
- [Exit codes](./reference/exit-codes.md) — process-level automation contract.
- [File layout](./reference/file-layout.md) — canonical authored and runtime paths.
- [Agent protocol](./specs/agent-contract.md)
- [Metric protocol](./specs/metric-contract.md)
- [Run bundle](./specs/run-bundle.md)
- [Trace protocol](./specs/trace-schema.md)

The command tree, generated schemas, and error registry are the executable sources of truth.

## Project and contributor context

- [Package architecture](https://github.com/hatim-s/attest/blob/main/docs/ARCHITECTURE.md)

- [Code taste and conventions](https://github.com/hatim-s/attest/blob/main/docs/TASTE.md)
- [Testing policy](https://github.com/hatim-s/attest/blob/main/docs/TESTING.md)
- [Package scripts](https://github.com/hatim-s/attest/blob/main/docs/SCRIPTS.md)
- [Telemetry policy](./TELEMETRY.md)
