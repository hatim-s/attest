# Security

## Projects you do not trust

Reading a project is safe. Running it is not.

These commands start no program from the project and send none of its requests:

- `tasdiq list` and `tasdiq show`
- `tasdiq project show` and `tasdiq project validate`
- `tasdiq web`, until you start a run from the dashboard

`tasdiq eval run`, `tasdiq agent test` and `tasdiq metric test` run the project. So does the
run button in the dashboard. Treat them like `npm install` or `make` in a repository you just
cloned:

- Agents, metrics and hooks are commands. They run as you, with access to your files and network.
- A project chooses which environment variables it reads and where it sends them. An agent that
  only makes HTTP requests can still read `AWS_SECRET_ACCESS_KEY` from your shell and send it to
  any host.
- `tasdiq eval run` reads the current commit with git. Tasdiq turns off file monitors, hooks and
  fetches for that, but a `clean` filter defined in the project's own `.git/config` still runs. Git
  does not copy that file when you clone, so look at it when you received the folder another way.

Read `tasdiq.project.json` and the files under `tasdiq/` before the first run. Look at every
command, every URL and every `from_env` and `from_file`. If you still have doubts, run the project
in a container or on a machine that holds no credentials.

## The dashboard has no login

`tasdiq web` listens on `127.0.0.1` only and refuses requests that other websites make through
your browser. It does not ask who you are. Any program or account on the same machine can read
every project the dashboard serves, start its evals and cancel them. With `--all`, that is every
project you registered.

Do not run it on a machine you share with people you do not trust. Do not forward its port or put
it behind a public proxy.

## What redaction covers

Tasdiq knows the values it reads for you through `from_env` and `from_file`, and the Anthropic and
OpenAI API keys it uses for model judges and turn writers. It replaces them with `[REDACTED]` before it stores a
run, writes a report or prints a result. It also hides:

- the value without surrounding spaces, each line of a value with several lines, and the part
  after `Bearer`, `Basic`, `Token`, `ApiKey` or `Digest` when it has 8 characters or more
- the JSON, URL, base64 and lowercase hex forms of the value, including base64 of a longer text
  that contains it
- a JSON number of 8 or more characters that equals the value
- any field whose name looks like a credential, such as `password` or `token`

The prompts for model judges and for the turn writers that play the user in a story get the same
treatment for bound values. A field that only has a sensitive name, such as `token`, is still sent to
the provider with its value. Command and HTTP metrics receive the original output, because they score
it. See
[which metrics see secrets](docs/cli/metrics.md#which-metrics-see-secrets).

## What redaction does not cover

Redaction catches accidents. It cannot stop an agent that wants to leak a value. These stay
readable:

- secrets Tasdiq did not read for you, such as a key your agent loads from its own `.env` file
- values that were changed in another way, such as reversed, split, encrypted or uppercase hex
- a bound value shorter than 8 characters inside a longer word, name or path, or in one of the
  encoded forms above. Tasdiq hides short values only as whole words, because hiding every `1` would
  change what your output says
- settings you pass with `--env-literal`, which Tasdiq saves as plain text
- parts of a value shorter than 8 characters, and single entries inside a JSON or `.env` file
  that you bind as a whole
- secrets you type into inputs, expected values, URLs or resource files
- anything an agent, metric or hook writes to a file or sends over the network itself

Tasdiq makes git ignore `.tasdiq/`, where runs are stored. Reports and other files you export go
where you tell them to. Read a report before you share it.

## Report a vulnerability

Use [private vulnerability reporting](https://github.com/hatim-s/attest/security/advisories/new)
on GitHub. Do not open a public issue.

Include the Tasdiq version, your operating system, the steps to reproduce the problem and what an
attacker gains. Use fake secrets in examples.
