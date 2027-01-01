# File layout

A project has files you write and commit, and local files that Tasdiq keeps in `.tasdiq/`:

```text
project/
├── tasdiq.project.json
├── tasdiq/
│   ├── agents/
│   │   └── <agent-id>.json
│   ├── tests/
│   │   └── <test-id>.json
│   ├── metrics/
│   │   └── <metric-id>.json
│   └── datasets/
│       ├── <dataset-id>.jsonl
│       └── <dataset-id>.meta.json
└── .tasdiq/
    ├── .gitignore
    ├── cloud.json
    ├── runs.db
    ├── project.lock/
    │   └── <owner-token>.json
    ├── transactions/
    │   └── <transaction-id>/
    │       └── journal.json
    └── eval-runs/
        ├── <run-id>.json
        └── <run-id>.cancel.json
```

Tasdiq creates a file or folder when it first needs it.

## Files you commit

| File                             | Holds                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------ |
| `tasdiq.project.json`            | The project's id, name and defaults, and the path and hash of every file below. Generated. |
| `tasdiq/agents/<id>.json`        | One agent. Secrets appear only as names of environment variables.                          |
| `tasdiq/tests/<id>.json`         | One test: its agent, its metrics with thresholds, its own cases and its datasets.          |
| `tasdiq/metrics/<id>.json`       | One metric.                                                                                |
| `tasdiq/datasets/<id>.jsonl`     | The cases of a dataset, one per line.                                                      |
| `tasdiq/datasets/<id>.meta.json` | The dataset's name, case count, and where its cases were imported from.                    |

Also commit the code that these files start: your agent, and the scripts of your metrics with the files they
import. The manifest does not list that code.

The names are fixed. After you edit one of these files, run
[`tasdiq project sync`](../cli/index.md#edit-files-by-hand).

Tasdiq looks for `tasdiq.project.json` in the current folder and its parents. `--project <dir>` names the
folder instead.

A generated case id comes from the content of the case. It stays the same when you move the case to a
dataset, change its `folder` or rename the dataset.

## Local files in `.tasdiq/`

Do not commit this folder. Runs hold what your agents answered. When Tasdiq creates it, it adds a
`.gitignore` with `*`, and never replaces one that you wrote. If git already tracks files in it, run
`git rm -r --cached .tasdiq`.

| Path                             | Holds                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `runs.db`                        | Every run, in SQLite. `runs.db-wal` and `runs.db-shm` appear while it is open.     |
| `cloud.json`                     | The link to a [cloud project](../cli/cloud.md) and the state of the last sync.     |
| `project.lock/`                  | The command that is changing the project now: its host, process id and a token.    |
| `transactions/<id>/journal.json` | A change in progress, with backups. The next command finishes it or takes it back. |
| `eval-runs/<run-id>.json`        | A run in progress. `tasdiq eval cancel` writes `<run-id>.cancel.json` beside it.   |

- Commands that read runs take `--store <path>` to read another `runs.db`.
- A command waits about two seconds for the lock. It removes a lock only when it can prove that the owner is
  gone. A lock from another host stays until you check it.
- Never delete a live lock, the SQLite side files of an open store, or a file in `eval-runs/` of a run that is
  still going.
- After `project_recovery_required`, keep the whole transaction folder and compare each reported path by hand.
- `--dry-run` writes nothing here.

## Files in your home folder

`~/.tasdiq` holds what Tasdiq keeps for you and not for one project. Set
[`TASDIQ_HOME`](https://github.com/hatim-s/attest/blob/main/docs/ENV.md#tasdiq-home-directory) to use
another folder. `cloud/credentials.json` holds your cloud session.

### Project registry

`projects.json` lists the projects that the [dashboard](../cli/dashboard.md#every-project-in-one-dashboard)
can show:

```json
{
  "schema": "tasdiq.projects.v1",
  "projects": [
    {
      "key": "support-bot",
      "name": "Support bot",
      "root": "/home/me/support-bot",
      "projectId": "01M2QK3J8V9WZ0F4T6XNB7H2KD",
      "registeredAt": "2026-10-18T12:00:00.000Z"
    }
  ]
}
```

`root` is the real path of the project and appears only once. `key` comes from the name, in lower case with
`-` for other characters. A second project with the same name gets `-2`. A key never changes.

Only you can read the file. Tasdiq refuses it with `registry_invalid` when it is malformed, when other users
can read or write it, or when a folder in its path is a symbolic link. If the file is missing, the registry
is empty.

## Files you ask for

| Option                                        | Writes                                                     |
| --------------------------------------------- | ---------------------------------------------------------- |
| `tasdiq eval run --junit <path>`              | A JUnit file. Replaces an existing one.                    |
| `tasdiq report <run-id> --output-file <path>` | An HTML report. Needs `--force` to replace a file.         |
| `tasdiq trace convert --output-file <path>`   | An `tasdiq.trace` file. Needs `--force` to replace a file. |

A path in an option can point anywhere and starts from the current folder. A path inside a request file, such
as `junit_path`, must stay in the project. Tasdiq refuses a path whose last part is a symbolic link.
