# Cloud commands

Tasdiq Cloud is the hosted dashboard. You run evaluations on your machine or in CI and upload the results.
Some deployments can also run evaluations themselves. The others answer `execution_unavailable` to
`cloud run`.

## Sign in and link a project

In a folder with an Tasdiq project:

```sh
tasdiq cloud login --url https://YOUR-CLOUD-ORIGIN
tasdiq cloud project create 'Support evaluation'
tasdiq cloud link PROJECT_ID
tasdiq cloud upload
```

`login` prints an address and a short code. Approve it in your browser. The session is stored in
`~/.tasdiq/cloud/credentials.json`, or under [`TASDIQ_HOME`](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#tasdiq-home-directory),
and works only for that origin. `tasdiq cloud logout` revokes it and deletes it.

`project create` prints the project id. `tasdiq cloud project list` shows the projects of your account.
`link` stores the origin, the project id and the state of the last sync in `.tasdiq/cloud.json`. It does not
replace a link to another project.

## Upload local results

```sh
tasdiq cloud upload
tasdiq cloud upload RUN_ID --output json
tasdiq eval run --all --upload
```

`upload` takes a run id and uses the newest finished run without one. It prints the dashboard URL. JSON has
`url` and `unchanged`. If you upload the same run again, `unchanged` is `true`.

The upload has the inputs, outputs, traces, metrics and inline artifacts of the run, so look at them first.
It collects no other files. The limit is 16 MiB per run and two minutes per upload.

`eval run --upload` checks your sign-in before the run and uploads the run when it is finished, also when a
test failed. The URL or the upload error goes to stderr. The exit code is still that of the evaluation.
`--upload` cannot be combined with `--from-json`.

## Project tokens and CI

Create a token on your machine, in a linked project:

```sh
tasdiq cloud token create --name ci
tasdiq cloud token list
tasdiq cloud token revoke TOKEN_ID
```

`create` prints the secret once. It starts with `atp_`. A token can only upload results to its own project.
These three commands need your saved session, so they stop with `token_scope` while the variables below are
set.

In CI, set `TASDIQ_CLOUD_URL` to the origin and `TASDIQ_CLOUD_TOKEN` to the secret, from your CI secret
manager. Then add `--upload` to `tasdiq eval run`. CI needs no link, because the token names the project. If
there is a link, it must be for the same project.

The two variables replace a saved session. Setting only one of them is an error.

## Push and pull a project

```sh
tasdiq cloud push --confirm-no-secrets
tasdiq cloud pull
tasdiq cloud pull --revision REVISION_ID
```

`push` uploads the manifest, the files it names and the code of custom metrics as a new revision. It does not
read `.env`, `.tasdiq` or any other file. Tasdiq rejects credentials in the request fields it knows, but it
cannot find every secret in text or code. Read your cases, request templates and metric code first, and then
pass `--confirm-no-secrets`. You need the flag only when files or metric builds changed. A push must fit in
5 MiB, and files must be UTF-8 text.

`pull` downloads the current revision, or the one you name. If you changed a file since the last sync and it
differs from the revision, `pull` stops, names the files and changes nothing. It has no option to overwrite
them. Move your copy away or undo your change, and then pull again.

### Pull into a new folder

`pull` needs the project's manifest before it can start, and `tasdiq init` would create a different one:

1. Copy `tasdiq.project.json` into the folder, from your repository or from the machine that pushed. Take the
   version that belongs to the revision you want.
2. Run `tasdiq cloud link PROJECT_ID`.
3. Run `tasdiq cloud pull`, with `--revision` for an older revision.
4. Add your agent, your `package.json` and your `tsconfig.json`, and install the packages that your metrics
   import. A revision holds none of them.

A file that is already in the folder and differs from the revision counts as a conflict. If `pull` names
`tasdiq.project.json`, the manifest belongs to another revision.

## Custom metrics in the cloud

A custom metric that runs in the cloud is a TypeScript or Python script in `tasdiq/metrics/code/`. Its command
must be `bun`, `python3` or `python` and that path, with no other arguments.

A Python script must be one file. It can import only part of the standard library.

A TypeScript script can import `node:` modules, your own files and installed packages:

```ts
import { readFileSync } from 'node:fs';
import { words } from 'lodash-es';
import { normalize } from './lib/normalize.ts';
import rubric from './lib/rubric.json';
```

If a script imports more than `node:` modules and `bun`, `push` bundles it into one JavaScript file on your
machine. That needs [Bun](https://bun.com) 1.4 or newer. Install your packages first. The bundle leaves out code
that the metric does not use, so import the functions you need instead of a whole library.

Your own files are different. `push` also uploads each file that the metric imports, in full, with its comments
and unused code. Do not keep anything in them that you would not upload.

### Which files go in

- Your own files must be in `tasdiq/metrics/code/`. `push` uploads the ones a metric imports, and `pull`
  restores them. They can be `.ts`, `.js`, `.mjs`, `.json` or `.txt`, with letters, digits, `-` and `_` in
  their names. Import them by their real relative path. A symbolic link, or an alias from `package.json` or
  `tsconfig.json`, does not work, because `push` does not upload those.
- Packages must be installed for the project, and imported by their own name instead of an alias. A package that
  your workspace links from another folder works too, unless that folder is hidden. `push` uploads the code that
  the metric uses, but not the package itself, so install packages again after `pull`.
- `push` refuses every other file, and everything in a hidden file or folder such as `.env`.

Without `--confirm-no-secrets`, `push` stops and lists every file that is new or changed, and the files and
packages in each build that changed. For a linked package, it shows where the files really are. An updated
package changes the build, so `push` asks again even if you changed no file of your own. The result of a push
lists all builds in `metric_builds`.

The build does not contain values from your environment or from `.env` files. It does not use `bunfig.toml`, and
it does not run Bun macros. The same files, packages, `tsconfig.json` and Bun version give the same build on
every machine.

### Same result as on your machine

A build uses the code and the `tsconfig.json` that `bun` uses when it runs your script from the project folder.
Bun's bundler still differs from its runtime in a few ways:

- When two files have a function or class with the same name, Bun renames one of them, for example to
  `ScoreError2`. Do not grade by `constructor.name` or a function's `name`.
- Bun leaves out code that a package marks as free of side effects, also when that is wrong. An import that only
  changes something global, such as `import 'some-polyfill'`, can disappear.
- Bun can load a CommonJS package later than on your machine. Do not rely on a file that must run before another
  import.
- Older CommonJS packages run in strict mode, where `this` can be `undefined` and an accidental global variable is
  an error.
- `import.meta.dir` and `__dirname` name the folder of the metric script, also inside a helper. A helper that
  compares `import.meta.url` with `process.argv[1]` therefore runs as if it were the script. Use
  `import.meta.main`, which works.
- When a metric uses a linked package, the options of the nearest `tsconfig.json` apply to each file, as in most
  other bundlers. `bun` itself takes them only from the project folder. This matters for decorators and for class
  fields without a value.

If a metric depends on one of these, compare a cloud run with a local one before you trust it.

### What does not work

`push` stops, and names the package or file, when a TypeScript metric needs one of these:

- A native addon, such as `sharp` or `better-sqlite3`.
- A built-in module that the cloud does not have. It has `assert`, `buffer`, `bun`, `console`, `crypto`,
  `events`, `fs`, `module`, `os`, `path`, `process`, `string_decoder`, `timers`, `url` and `util`.
- A part of `Bun` that the cloud does not have. It has `argv`, `env`, `file`, `inspect`, `main`, `nanoseconds`,
  `revision`, `sleep`, `sleepSync`, `stderr`, `stdin`, `stdout`, `version` and `write`.
- An `import()` or `require()` whose module is known only at run time, or an `import()` of a built-in module.
- A load that Bun cannot follow, also inside `try`. In your own TypeScript, `createRequire` and `import.meta.require`
  are always refused, so use `import`. Of the packages, `js-yaml` 3, and so `gray-matter`, loads `esprima` like that.
  Use `js-yaml` 4 or `yaml`.
- More than 1 MiB of code for one metric. The error names the largest parts.

This also applies to a call that your metric never reaches. For example, `papaparse` can read Node streams, so
`push` refuses it even if you only parse text.

`push` cannot see that a metric or a package reads a file at run time, for example with `readFileSync` or
`Bun.file`. That file is not in the cloud, so the metric fails when it runs. Import your data instead. A package
that reads its own `.wasm` file does not work.

## Run in the cloud

This needs a deployment that can run evaluations.

```sh
tasdiq cloud run faq
tasdiq cloud status RUN_ID
tasdiq cloud result RUN_ID
tasdiq cloud events RUN_ID --after CURSOR
tasdiq cloud cancel RUN_ID
```

`run` submits the linked revision and returns at once. Closing the terminal does not cancel the run. It takes
test ids or `--all`, and the same `--case`, `--tag`, `--folder`, `--dataset`, `--sample`, `--seed`,
`--concurrency` and `--timeout` as [`tasdiq eval run`](./eval-runs.md). `--revision` runs an older revision.

It prints a retry key before it submits. If the connection drops, repeat the command with
`--idempotency-key KEY` to get the same run instead of a second one. A different selection or revision needs a
new key.

`status` shows the progress, and `result` shows the summary of a finished run. `events` returns the stored
events and a `next_cursor`. Pass that to `--after` to read only what is new.

The inputs, outputs, traces and artifacts of a cloud run are deleted 30 days after it finishes. For a run you
uploaded, they are deleted 30 days after the upload. The events of a cloud run are deleted after seven days. The
summary, the list of cases and comparisons with other runs stay.
