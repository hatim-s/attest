# Security

## Projects you do not trust

Reading a project is safe. Running it is not.

These commands start no program from the project and send none of its requests:

- `attest list` and `attest show`
- `attest project show` and `attest project validate`
- `attest web`, until you start a run from the dashboard

`attest eval run`, `attest agent test` and `attest metric test` run the project. So does the
run button in the dashboard. Treat them like `npm install` or `make` in a repository you just
cloned:

- Agents, metrics and hooks are commands. They run as you, with access to your files and network.
- A project chooses which environment variables it reads and where it sends them. An agent that
  only makes HTTP requests can still read `AWS_SECRET_ACCESS_KEY` from your shell and send it to
  any host.

Read `attest.project.json` and the files under `attest/` before the first run. Look at every
command, every URL and every `from_env` and `from_file`. If you still have doubts, run the project
in a container or on a machine that holds no credentials.

## The dashboard has no login

`attest web` listens on `127.0.0.1` only and refuses requests that other websites make through
your browser. It does not ask who you are. Any program or account on the same machine can read
every project the dashboard serves, start its evals and cancel them. With `--all`, that is every
project you registered.

Do not run it on a machine you share with people you do not trust. Do not forward its port or put
it behind a public proxy.

## What redaction covers

Attest knows the values it reads for you through `from_env` and `from_file`, and the Anthropic and
OpenAI API keys it uses for model judges. It replaces them with `[REDACTED]` before it stores a
run, writes a report or prints a result. It also hides:

- the value without surrounding spaces, each line of a value with several lines, and the part
  after a word such as `Bearer`
- the JSON, URL, base64 and lowercase hex forms of the value, including base64 of a longer text
  that contains it
- any field whose name looks like a credential, such as `password` or `token`

The prompt for a model judge gets the same treatment for bound values. Command and HTTP metrics
receive the original output, because they score it. See
[which metrics see secrets](docs/cli/metrics.md#which-metrics-see-secrets).

## What redaction does not cover

Redaction catches accidents. It cannot stop an agent that wants to leak a value. These stay
readable:

- secrets Attest did not read for you, such as a key your agent loads from its own `.env` file
- values that were changed in another way, such as reversed, split, encrypted or uppercase hex
- parts of a value shorter than 8 characters, and single entries inside a JSON or `.env` file
  that you bind as a whole
- secrets you type into inputs, expected values, URLs or resource files
- anything an agent, metric or hook writes to a file or sends over the network itself

Attest makes git ignore `.attest/`, where runs are stored. Reports and other files you export go
where you tell them to. Read a report before you share it.

## Report a vulnerability

Use [private vulnerability reporting](https://github.com/hatim-s/attest/security/advisories/new)
on GitHub. Do not open a public issue.

Include the Attest version, your operating system, the steps to reproduce the problem and what an
attacker gains. Use fake secrets in examples.
