# Releases

A release is ten npm packages: `@tasdiq/contracts`, `@tasdiq/core`, `@tasdiq/api`, `@tasdiq/executor`,
`@tasdiq/client`, `@tasdiq/runtime`, `@tasdiq/web`, `@tasdiq/local`, `@tasdiq/cli` and `@tasdiq/schemas`. Their
versions move together. The web package holds the built dashboard, so CLI users install no frontend tools.

The version decides the npm tag. `x.y.z` gets `latest`, and `x.y.z-alpha.n` gets `alpha`. The first release is
`0.1.0`. The product is still an alpha.

## Prepare a candidate

You need Bun 1.4 or newer, and npm and pnpm on `PATH`. From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run format:check
bun run test
bun run test:fuzz
bun run release:check
```

`release:check` builds the packages and writes ten archives and `SHA256SUMS` to `dist/release/`. It serves them
from a temporary registry on loopback, installs them with npm and pnpm in separate projects, and runs the
quickstart, an evaluation, a report and the public APIs from the installed packages. It also rejects
dependency install scripts, and tests the CLI next to Effect 3. The archives stay in `dist/release/`, next to a
file `COMMIT` with the source commit. `release:publish` compares that commit with your checkout.

`release:pack` only builds and packs. Each archive gets the license and the notice, contains no source or
tests, and names its sibling packages by exact version. `@tasdiq/cli` also contains `llms.txt` and the user
guides from `docs/`, so correct the docs before you pack.

CI runs `release:check` on macOS and Linux and keeps the archives for testers as
`release-packages-macos-latest` and `release-packages-ubuntu-latest`.

### Supported Node.js versions

The packages support Node.js 22.15 through 22.x, and 23.4 or newer. CI tests the latest Node 22 on macOS and
22.15.0 on Linux. Windows is not tested.

The floor comes from read-only report access. On Node 22.13.0, an installed CLI finished its evaluation but
could not open the report database. `node:sqlite` fails there with `ERR_SQLITE_ERROR: unable to open database
file` for a `file:` URI with `?immutable=1`. The same steps pass on 22.15.0.

## Test without publishing

Copy the ten archives and `SHA256SUMS` to the tester's machine. In their folder, check them with
`shasum -a 256 -c SHA256SUMS` on macOS or `sha256sum -c SHA256SUMS` on Linux. Then, in a new folder:

```sh
npm init -y
npm install -D /absolute/path/to/release/*.tgz
npx tasdiq --version
```

Install all ten together. The CLI archive alone needs sibling packages that npm does not have yet.

## Publish

Run `npm` commands outside the repository, because the root manifest requires Bun. Run `bun`, `git` and `gh`
commands in the repository.

1. For the first release, sign in to npmjs.com with the account that will own the packages and create the
   free organisation `tasdiq`. It did not exist on 2026-12-31. If the name is taken, see
   [If the scope changes](#if-the-scope-changes).

2. Outside the repository, log in with a separate npm config file, so that another npm login on the machine
   stays as it is. Use the same terminal for the steps after this one:

   ```sh
   npm login --userconfig ~/.npmrc-tasdiq
   export NPM_CONFIG_USERCONFIG=~/.npmrc-tasdiq
   npm whoami
   ```

3. In the repository, check out the reviewed commit with a clean worktree and build the archives:

   ```sh
   bun install --frozen-lockfile
   bun run release:check
   ```

4. Do a dry run. It publishes nothing:

   ```sh
   bun run release:publish --user <npm user>
   ```

   It stops if the worktree is dirty, if the archives were built from another commit, if an archive does not
   match `SHA256SUMS`, if npm is logged in as someone else, or if npm's `registry` or `@tasdiq:registry` setting
   names another registry. It prints the destination.

5. Publish. npm may ask for two-factor confirmation for each package:

   ```sh
   bun run release:publish --user <npm user> --confirm
   ```

   If it stops partway, run the same command again with the same archives. It skips each version that npm
   already has with the same contents. A published version number cannot be used again.

   To rehearse this step, run a registry on your machine and name it. The script accepts only a loopback
   address here, and sends the login check, the version checks and the packages to it:

   ```sh
   bun run release:publish --user <local user> --registry http://127.0.0.1:4873/ --confirm
   ```

6. Run the install checks against npm:

   ```sh
   bun run release:verify
   ```

   If it cannot find a version, npm may not serve it everywhere yet. Wait a few minutes and run it again.

## After publishing

When `release:verify` passes, tag the commit you published and create the GitHub release from its
[CHANGELOG.md](../CHANGELOG.md) entry:

```sh
git tag -a v0.1.0 -m v0.1.0
git push origin v0.1.0
awk '/^## / { show = ($2 == "0.1.0"); next } show' CHANGELOG.md > /tmp/tasdiq-notes.md
gh release create v0.1.0 --verify-tag --title v0.1.0 --notes-file /tmp/tasdiq-notes.md
```

## Later releases

1. Set the new version in all ten packages and in their entries in `bun.lock`. `bun install` does not change
   those entries.
2. Add an entry to `CHANGELOG.md`. Say what a user has to change.
3. Update the version in the install step of [the CI guide](cli/ci.md#github-actions).
4. Merge, then repeat the steps above from "Prepare a candidate".

To test a version with users before it becomes the default, release `x.y.z-alpha.n` first. They install it with
`npm install -g @tasdiq/cli@alpha`. `latest` stays on the version before it.

pnpm 11 and newer avoid versions published within the last day. A pnpm user who names no version gets a new
release about a day later.

### If the scope changes

Update the package names, imports, packaging and docs together. In the docs and READMEs, the scope is
wherever this finds it:

```sh
grep -rln '@tasdiq/' README.md CHANGELOG.md llms.txt docs packages/*/README.md packages/site/index.html
```

`release:check` runs the commands in `packages/cli/README.md` and `docs/integrations/typescript.md`, so it
fails if those two are wrong.

## Before calling it stable

`0.1.0` is an alpha with a normal version number. A stable release also needs:

- A confirmed public name.
- Passing macOS and Linux CI on the exact release commit.
- End-to-end evaluations from external testers, including agent failures, cancellation, metric errors,
  saved results and dashboard review.
- A documented policy for schema and database changes after users have real runs.
- A declared platform support policy, and Windows validation if Windows is offered.
- Release notes with known limits, upgrade instructions and a way to report problems.
