# Changelog

## 0.1.0

The first public alpha of Tasdiq, a command-line tool for testing AI agents.

What it can do:

- Connect an agent that you start as a command, call over HTTP or a WebSocket, or write as a Node function.
- Read cases from JSONL, JSON or CSV, and test conversations with several turns.
- Grade answers by exact text, contained text, JSON schema, a model as judge, or your own script or HTTP service.
- Check which tools an agent called and in what order, from the trace it returns.
- Keep every run in a SQLite file on your machine, and show why a case failed.
- Compare two runs, and list the cases that regressed or were fixed.
- Show runs in a local dashboard, and export one run as an HTML file.
- Run in CI with exit codes and a JUnit file, and print JSON for scripts and coding agents.

Install it with `npm install -g @tasdiq/cli`, then follow the
[quickstart](https://github.com/hatim-s/attest/blob/main/docs/quickstart.md).

You need Node.js 22.15 through 22.x, or 23.4 and newer.

Known limits:

- Windows is not supported yet. CI tests macOS and Linux.
- Commands and TypeScript APIs may change between versions.

Tasdiq [sends no telemetry](https://github.com/hatim-s/attest/blob/main/docs/TELEMETRY.md).

To report a problem, open an [issue](https://github.com/hatim-s/attest/issues). Report a vulnerability
[privately](https://github.com/hatim-s/attest/blob/main/SECURITY.md#report-a-vulnerability).
