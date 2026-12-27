# Cloud commands

Attest Cloud is the hosted dashboard. You run evaluations on your machine or in CI and upload the results.
Some deployments can also run evaluations themselves. The others answer `execution_unavailable` to
`cloud run`.

## Sign in and link a project

In a folder with an Attest project:

```sh
attest cloud login --url https://YOUR-CLOUD-ORIGIN
attest cloud project create 'Support evaluation'
attest cloud link PROJECT_ID
attest cloud upload
```

`login` prints an address and a short code. Approve it in your browser. The session is stored in
`~/.attest/cloud/credentials.json`, or under [`ATTEST_HOME`](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#attest-home-directory),
and works only for that origin. `attest cloud logout` revokes it and deletes it.

`project create` prints the project id. `attest cloud project list` shows the projects of your account.
`link` stores the origin, the project id and the state of the last sync in `.attest/cloud.json`. It does not
replace a link to another project.

## Upload local results

```sh
attest cloud upload
attest cloud upload RUN_ID --output json
attest eval run --all --upload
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
attest cloud token create --name ci
attest cloud token list
attest cloud token revoke TOKEN_ID
```

`create` prints the secret once. It starts with `atp_`. A token can only upload results to its own project.
These three commands need your saved session, so they stop with `token_scope` while the variables below are
set.

In CI, set `ATTEST_CLOUD_URL` to the origin and `ATTEST_CLOUD_TOKEN` to the secret, from your CI secret
manager. Then add `--upload` to `attest eval run`. CI needs no link, because the token names the project. If
there is a link, it must be for the same project.

The two variables replace a saved session. Setting only one of them is an error.

## Push and pull a project

```sh
attest cloud push --confirm-no-secrets
attest cloud pull
attest cloud pull --revision REVISION_ID
```

`push` uploads the manifest, the files it names and the code of custom metrics as a new revision. It does not
read `.env`, `.attest` or any other file. Attest rejects credentials in the request fields it knows, but it
cannot find every secret in text or code. Read your cases, request templates and metric code first, and then
pass `--confirm-no-secrets`. You need the flag only when files changed. A push must fit in 5 MiB, and files
must be UTF-8 text.

A custom metric that runs in the cloud must be one TypeScript or Python file in `attest/metrics/code/`. Its
command must be `bun`, `python3` or `python` and that path, with no other arguments. It cannot import your
own modules or installed packages.

`pull` downloads the current revision, or the one you name. If you changed a file since the last sync and it
differs from the revision, `pull` stops, names the files and changes nothing. It has no option to overwrite them. On the first pull, a local file that
differs also counts as a conflict.

## Run in the cloud

This needs a deployment that can run evaluations.

```sh
attest cloud run faq
attest cloud status RUN_ID
attest cloud result RUN_ID
attest cloud events RUN_ID --after CURSOR
attest cloud cancel RUN_ID
```

`run` submits the linked revision and returns at once. Closing the terminal does not cancel the run. It takes
test ids or `--all`, and the same `--case`, `--tag`, `--folder`, `--dataset`, `--sample`, `--seed`,
`--concurrency` and `--timeout` as [`attest eval run`](./eval-runs.md). `--revision` runs an older revision.

It prints a retry key before it submits. If the connection drops, repeat the command with
`--idempotency-key KEY` to get the same run instead of a second one. A different selection or revision needs a
new key.

`status` shows the progress, and `result` shows the summary of a finished run. `events` returns the stored
events and a `next_cursor`. Pass that to `--after` to read only what is new.

The inputs, outputs, traces and artifacts of a cloud run are deleted five days after it finishes. The summary
stays. This does not apply to runs you uploaded.
