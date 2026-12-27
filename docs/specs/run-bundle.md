---
title: Run bundle format
---

# Run bundle format

A run bundle is one run and its cases in a single NDJSON file. No CLI command writes or reads
bundles. Use `exportRunBundle` and `readRunBundle` from `@attest/local/store`.

## Format

Each bundle is UTF-8 NDJSON. Every line is canonical, whitespace-free JSON with object keys sorted recursively. The final newline is allowed but is not included in the content hash.

| Position              | `type`          | Required fields              | Meaning                                                              |
| --------------------- | --------------- | ---------------------------- | -------------------------------------------------------------------- |
| First                 | `bundle_header` | `schema`, `run`              | Declares `attest.bundle` and embeds a `RunRecord`-shaped JSON value. |
| Middle (zero or more) | `case`          | `case`                       | Embeds one `CaseRecord`-shaped JSON value, including its `metrics`.  |
| Final                 | `bundle_footer` | `case_count`, `content_hash` | States the number of case lines and the SHA-256 integrity hash.      |

`content_hash` is the lowercase hexadecimal SHA-256 digest of every line before the footer, joined with a single newline byte (`\n`). The footer line and a trailing newline are excluded.

## Validation

The header schema is `attest.bundle`. `readRunBundle` reads the whole bundle and verifies it
before yielding any line. It checks for exactly one header in first position, the header schema,
each case record's shape, a single final footer, `case_count`, and `content_hash`.

It rejects unknown line types, malformed JSON or records, duplicate or misplaced headers and
footers, a missing footer, a mismatched case count, and a mismatched hash. Because the footer
hash covers every earlier line, appending lines to a finished bundle makes it invalid.

Case identity is unique inside one bundle. Two case lines with the same `suiteName` and
`caseId`, or the same `rowId`, make the bundle invalid, and the error names the first
duplicate. The same `caseId` in two different suites is allowed.

## Atomicity

`exportRunBundle` takes a file path or a writable stream. For a path, it writes the whole bundle
to a temporary sibling file and renames it into place. A missing run fails before the temporary
file exists. A stream gets lines as they are written, so a reader can see partial data if the
stream later fails.

Story cases carry full turn evidence in `case.diagnostics.storyTurns`. Each entry includes the
turn id and index, verdict, effective input when available, output or error, artifacts, metric
evaluations, start time and duration. The turn field `ended_by` is `output`, `agent_error`,
`writer_error`, or `hook_error`. A `hook_error` turn has the hook's `error`, and also the `output`
when the agent had answered before the hook failed. Generated turns add the writer configuration, instructions, duration and token
usage when reported. The case's recorded expectation, tags and folder are in
`case.diagnostics.caseDefinition` when available. A bundle retains this evidence without the
local crash receipt files. Older bundles may carry only the turn index.
