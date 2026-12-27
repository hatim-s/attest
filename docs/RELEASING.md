# Alpha releases

The first candidate is `0.1.0-alpha.0`. Alpha packages use the npm `alpha` tag. The
release includes `@tasdiq/contracts`, `@tasdiq/core`, `@tasdiq/api`, `@tasdiq/executor`,
`@tasdiq/client`, `@tasdiq/runtime`, `@tasdiq/local`, `@tasdiq/web`, `@tasdiq/cli`, and
`@tasdiq/schemas`. Their versions move together. The web package contains the
prebuilt dashboard and does not install a frontend toolchain for CLI users.

## Prepare a candidate

Use Bun 1.4 or newer to develop and build. Published packages support Node.js 22.15 through 22.x and Node.js 23.4 or newer. The CLI uses Node via its executable shebang; Bun is not required
to use the published CLI. Alpha CI checks macOS with the latest Node 22 and Linux with Node 22.15.0. Windows is not yet a
validated target.

The Node floor covers read-only report access. A packed installation on Node
22.13.0 completed its native-agent evaluation but failed to open the report database.
A direct `node:sqlite` check reproduced `ERR_SQLITE_ERROR: unable to open database
file` when opening a `file:` URI with `?immutable=1`. The complete installed
evaluation and report journey passes on Node 22.15.0.

From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run format:check
bun run test
bun run test:fuzz
bun run release:check
```

`release:check` builds the packages, regenerates JSON Schemas, and creates ten
archives and their `SHA256SUMS` file in `dist/release/`. It serves the archives from a
temporary loopback registry and installs `@tasdiq/cli@alpha` with npm and pnpm in separate
projects. It checks for dependency install scripts, runs the installed CLI's quickstart
and evaluation, and verifies its persisted HTML report. It also runs the CLI with npm
beside Effect 3. A separate npm install adds the standalone SDK and schemas for
checks of public declarations, CommonJS, SQLite,
JSON Schemas, and the dashboard HTTP response. Have npm and pnpm on PATH. The check
stops the registry and removes the temporary projects when finished. The
archives remain available for inspection and distribution.

`release:pack` performs only the build, schema generation, and packaging. Packaging
copies the root Apache-2.0 license and NOTICE into each archive, excludes source and tests,
removes development scripts and dependencies,
and replaces workspace dependency
references with exact candidate versions. Publish these archives, not the raw
workspace directories. A `prepublishOnly` guard rejects direct workspace publication.

CI runs the isolated install check on macOS and Linux and uploads the archives as
`alpha-packages-macos-latest` and `alpha-packages-ubuntu-latest` artifacts.

## Test without publishing

Copy all ten archives and `SHA256SUMS` to a tester's machine. From their directory,
verify the files with `shasum -a 256 -c SHA256SUMS` on macOS or
`sha256sum -c SHA256SUMS` on Linux. In a separate project directory:

```sh
npm init -y
npm install -D /absolute/path/to/release/*.tgz
npx tasdiq --version
npx tasdiq --help
```

Install all ten archives together because their exact alpha versions may not yet
exist on npm. The CLI archive alone cannot satisfy unpublished sibling packages.

## Publish to npm

Publishing requires an npm account with permission to publish every `@tasdiq`
package. A missing package on npm does not establish ownership of its scope.
Confirm the final package scope before the first publication. If it changes, see
[If the scope changes](#if-the-scope-changes).

Authenticate and confirm scope permissions before proceeding.

Run npm account and publication commands outside the repository because the root
manifest intentionally requires Bun as its development package manager. After the
candidate checks pass, publish the reviewed archives in dependency order:

```sh
RELEASE_DIR=/absolute/path/to/tasdiq/dist/release
PUBLISH_WORKDIR="$(mktemp -d)"
cd "$PUBLISH_WORKDIR"
npm whoami
npm publish "$RELEASE_DIR/tasdiq-contracts-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-core-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-api-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-executor-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-client-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-runtime-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-web-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-local-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-cli-0.1.0-alpha.0.tgz" --access public --tag alpha
npm publish "$RELEASE_DIR/tasdiq-schemas-0.1.0-alpha.0.tgz" --access public --tag alpha
```

Wait for each package to appear on the registry before publishing its dependents.
If publication stops partway through, inspect the registry and resume with the
remaining archives. Published version numbers cannot be reused.

Then verify from a new directory using only the registry:

```sh
npm init -y
npm install -D @tasdiq/cli@alpha
npx tasdiq --version
npx tasdiq project init demo --name Demo --output json
```

Outside an Tasdiq project, use `npx @tasdiq/cli@alpha`. The unscoped npm package
named `tasdiq` belongs to a different project.

At the first publish, confirm whether npm points `latest` at the first version
even with `--tag alpha`. If it does, publishing later alphas with `--tag alpha`
will leave `latest` on the first version. While the alpha is the default release,
move `latest` after each subsequent alpha with
[`npm dist-tag add`](https://docs.npmjs.com/cli/v11/commands/npm-dist-tag/).
For example, run `npm dist-tag add @tasdiq/cli@0.1.0-alpha.1 latest` and repeat for
the other release packages.

Tag the reviewed commit and write release notes only after the registry check
passes. Future candidates increment every public package version together, for
example `0.1.0-alpha.1`, followed by `bun install` to update the lockfile.

## Change the docs on publish day

Until the packages are on npm, the docs describe a build from source. After the registry check passes,
change these places in one commit:

| File                                 | What to change                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `README.md`, "Install"               | Replace the clone, the build and the shell function with `npm install -D @tasdiq/cli@alpha` and `npx tasdiq`. Remove "not on npm yet" and Bun from the requirements.                                         |
| `docs/quickstart.md`                 | Commands call `tasdiq`. Say that a local install needs `npx tasdiq`, or tell readers to define `tasdiq() { npx tasdiq "$@"; }`. The quickstart works in a temporary folder, so say how it finds the install. |
| `docs/index.md`, "Start here"        | "builds Tasdiq from source" in the first step.                                                                                                                                                               |
| `llms.txt`                           | The paragraph that starts with "Not on npm yet", and "install from source" under "The path, in order".                                                                                                       |
| `docs/cli/ci.md`, "GitHub Actions"   | Replace the second checkout, `setup-bun` and "Build Tasdiq" with one install step. Change the bullet about `ref: main` to a pinned package version.                                                          |
| `docs/integrations/native.md`        | "Use a Node function": replace `release:pack` and the archive path with `npm install @tasdiq/client@alpha`.                                                                                                  |
| `docs/integrations/typescript.md`    | The install steps before "Write a native agent": `npm install -D @tasdiq/cli@alpha` and `npm install @tasdiq/contracts@alpha`.                                                                               |
| `docs/integrations/tasdiq-client.md` | The install steps under "Example": `npm install @tasdiq/client@alpha`.                                                                                                                                       |

Find anything this list misses:

```sh
grep -rnE 'not on npm|release:pack|dist/release|tasdiq-source|TASDIQ_CLI' README.md llms.txt docs
```

The READMEs of `packages/cli`, `packages/client` and `packages/contracts` already use the npm commands,
because npm shows them on the package page. Do not change them.

### If the scope changes

Update the package names, imports, packaging and docs together. In the docs and READMEs, the scope is
wherever this finds it:

```sh
grep -rln '@tasdiq/' README.md llms.txt docs packages/*/README.md
```

`release:check` runs the commands in `packages/cli/README.md` and `docs/integrations/typescript.md`, so it
fails if those two are wrong.

## Before a stable release

A successful alpha package check covers local installation and basic operation.
A stable release also needs:

- A confirmed public name and npm ownership, plus registry installation evidence.
- Passing macOS and Linux CI on the exact release commit.
- End-to-end evaluations from external testers, including agent failures,
  cancellation, metric errors, persisted results, and dashboard review.
- A documented policy for schema and database changes after users have real runs.
- A declared platform support policy and Windows validation if Windows is offered.
- Release notes with known limitations, upgrade instructions, and an issue-reporting
  path.

The current packaging command deliberately accepts alpha versions only. Stable
publication needs an explicit update to that guard and the package publish tag.
