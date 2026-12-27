import { isRecord, isString, parseCliResult, parseJson, parseManifest } from './release-json.js';
import { startReleaseRegistry } from './release-registry.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));

const execFileAsync = promisify(execFile);

/** Checks package manifests in both npm's tree and pnpm's virtual store. */
const checkInstallScripts = async (directory: string): Promise<number> => {
  const modules = join(directory, 'node_modules');
  const entries = await readdir(modules, { recursive: true, withFileTypes: true });
  const packageFiles = /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/(?:package\.json|binding\.gyp)$/;
  const manifests = new Set<string>();

  for (const entry of entries) {
    if (entry.name !== 'package.json' && entry.name !== 'binding.gyp') continue;
    const path = join(entry.parentPath, entry.name);

    if (!packageFiles.test(relative(directory, path).split(sep).join('/'))) continue;

    assert(entry.name === 'package.json', `Unexpected native build file in ${path}`);
    // pnpm can expose the same installed manifest through several dependency links.
    const installed = await realpath(path);

    if (manifests.has(installed)) continue;
    manifests.add(installed);
    const manifest = parseJson(await readFile(installed, 'utf8'));
    assert(isRecord(manifest));
    const scripts = manifest.scripts;

    if (scripts !== undefined) {
      assert(isRecord(scripts));

      for (const lifecycle of ['preinstall', 'install', 'postinstall']) {
        assert(!(lifecycle in scripts), `Unexpected ${lifecycle} script in ${path}`);
      }
    }
  }

  assert(manifests.size > 0, 'Expected installed dependency manifests.');

  return manifests.size;
};

/** Installs the CLI as a user would, with separate package manager state for each run. */
const install = async (
  manager: 'npm' | 'pnpm',
  directory: string,
  registry: string,
  dependencies: string[],
): Promise<void> => {
  const flags =
    manager === 'npm'
      ? ['install', '--no-audit', '--no-fund', '--cache', join(directory, 'npm-cache')]
      : [
          'add',
          '--store-dir',
          join(directory, 'pnpm-store'),
          '--config.cache-dir=' + join(directory, 'pnpm-cache'),
        ];

  const started = performance.now();
  // Scan the installed manifests before any lifecycle scripts are allowed to run.
  await execFileAsync(
    manager,
    [...flags, '--ignore-scripts', '--registry', registry, '-D', ...dependencies],
    { cwd: directory, timeout: 180_000 },
  );
  const elapsed = (performance.now() - started) / 1000;
  const count = await checkInstallScripts(directory);

  const kib = execFileSync('du', ['-sk', 'node_modules'], {
    cwd: directory,
    encoding: 'utf8',
  }).split(/\s+/)[0];

  console.log(
    `${manager} installed ${dependencies.join(' ')} in ${elapsed.toFixed(1)} s (${count} packages, ${kib} KiB).`,
  );
};

/** Runs the five commands from the packed README using the installed executable. */
const checkQuickstart = async (directory: string): Promise<void> => {
  const readme = await readFile(join(directory, 'node_modules/@attest/cli/README.md'), 'utf8');
  const quickstart = /## Quickstart[\s\S]*?```sh\n([\s\S]*?)```/.exec(readme)?.[1];
  assert(quickstart, 'Expected a quickstart in the packed CLI README.');
  const quickstartDirectory = join(directory, 'quickstart');
  await mkdir(quickstartDirectory);
  execFileSync('sh', ['-e', '-c', quickstart], {
    cwd: quickstartDirectory,
    env: {
      ...process.env,
      ATTEST_HOME: join(directory, 'attest-home'),
      npm_config_cache: join(directory, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
    },
    stdio: 'inherit',
    timeout: 120_000,
  });
};

/** Exercises project initialization, evaluation and reporting with the installed CLI. */
const checkCli = async (directory: string, version: string): Promise<void> => {
  const env = { ...process.env, ATTEST_HOME: join(directory, 'attest-home') };
  const cli = join(directory, 'node_modules/.bin/attest');
  const projectDirectory = join(directory, 'demo');

  const runCli = (...args: string[]): string =>
    execFileSync(cli, args, { cwd: directory, encoding: 'utf8', env, timeout: 30_000 });

  assert.equal(runCli('--version').trim(), version);
  assert.match(runCli('--help'), /Usage: attest/);

  const initialized = parseCliResult(
    runCli('project', 'init', 'demo', '--name', 'Release check', '--output', 'json'),
  );

  assert.equal(initialized.ok, true);
  await cp(
    join(root, 'packages/cli/src/acceptance/_tests_/fixtures/quickstart/native-agent.mjs'),
    join(projectDirectory, 'agent.mjs'),
  );
  await cp(
    join(root, 'packages/cli/src/acceptance/_tests_/fixtures/quickstart/agent-cases.jsonl'),
    join(projectDirectory, 'cases.jsonl'),
  );

  const projectCli = (...args: string[]): string =>
    execFileSync(cli, args, { cwd: projectDirectory, encoding: 'utf8', env, timeout: 30_000 });

  for (const args of [
    ['agent', 'add', 'support', '--argv-json', '["node","./agent.mjs"]', '--timeout', '5s'],
    ['metric', 'add', 'exact', '--preset', 'output-contains', '--value', '"policy"'],
    ['test', 'add', 'smoke', '--agent', 'support', '--metric', 'exact'],
    ['test', 'case', 'import', 'smoke', './cases.jsonl'],
  ]) {
    assert.equal(parseCliResult(projectCli(...args, '--output', 'json')).ok, true);
  }

  const evaluation = parseCliResult(projectCli('eval', 'run', 'smoke', '--output', 'json'));

  assert.equal(evaluation.ok, true);
  assert(evaluation.ok && isRecord(evaluation.result));
  assert.equal(evaluation.result.verdict, 'pass');
  assert(isString(evaluation.result.run_id));
  assert.ok(evaluation.result.run_id);
  projectCli('report', evaluation.result.run_id, '--output', 'report.html');
  assert.match(await readFile(join(projectDirectory, 'report.html'), 'utf8'), /<html/);
};

/** Checks installed public runtime and declaration entry points in an npm consumer. */
const checkPublicPackages = async (directory: string): Promise<void> => {
  // Resolve only installed packages. This catches workspace symlink and missing asset mistakes.
  await writeFile(
    join(directory, 'verify.mjs'),
    `import { Effect } from 'effect';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { cliResultSchema, parseWithSchema } from '@attest/contracts';
import { openStore, withStoreScope } from '@attest/local/store';
import { startViewServer } from '@attest/local/view-server';
import { invokeAgent, justBashIsolation } from '@attest/executor';
import { createAgentRunner } from '@attest/client';
import { collectArtifacts, serveAgentRunner } from '@attest/client/node';
import { createPiHandler } from '@attest/client/pi';
import { executeResolvedEvalPlan } from '@attest/runtime';
import { createSingleProjectCatalog, selectCases } from '@attest/core';
import { dashboardHtml } from '@attest/web/embedded';
import { runCli } from '@attest/cli';
assert.equal(typeof runCli, 'function');
assert.equal(typeof invokeAgent, 'function');
// Acquiring the optional adapter in this install must fail with an actionable message.
await assert.rejects(
  Effect.runPromise(justBashIsolation()({ signal: new AbortController().signal })),
  /Run npm install just-bash to use justBashIsolation/,
);
assert.equal(typeof collectArtifacts, 'function');
assert.equal(typeof createPiHandler(), 'function');
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
const runner = yield* createAgentRunner({ handler: () => Effect.succeed({ output: null }), triggerToken: 'release-check' });
const served = yield* serveAgentRunner(runner, { port: 0 });
yield* Effect.promise(async () => {
  const trigger = await fetch(served.url, { method: 'POST', headers: { authorization: 'Bearer release-check', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(trigger.status, 400);
});
yield* runner.close();
})));
assert.equal(typeof executeResolvedEvalPlan, 'function');
assert.equal(typeof selectCases, 'function');
assert.equal(parseWithSchema(cliResultSchema, {}).ok, false);
assert.ok(dashboardHtml.includes('<html'));
const schema = JSON.parse(await readFile(new URL(import.meta.resolve('@attest/schemas/generated/project.json')), 'utf8'));
assert.ok(schema.$schema);
await Effect.runPromise(withStoreScope((owner) => Effect.scoped(Effect.gen(function* () {
  const store = yield* openStore('release-check.db', owner);
  assert.deepEqual(yield* store.runs.listRuns(), { items: [] });
  const server = yield* startViewServer({
    catalog: createSingleProjectCatalog({ key: 'release', name: 'Release' }, store.runs),
    close: () => Effect.void,
    indexHtml: dashboardHtml,
    port: 0,
  });
  try {
    const response = yield* Effect.promise(() => fetch(server.url));
    assert.equal(response.status, 200);
    assert.ok((yield* Effect.promise(() => response.text())).includes('window.__ATTEST_BOOTSTRAP__='));
    const runs = yield* Effect.promise(() => fetch(new URL('/api/projects/release/runs', server.url)));
    assert.deepEqual(yield* Effect.promise(() => runs.json()), { items: [] });
  } finally {
    yield* server.close();
  }
}))));
`,
  );
  execFileSync('node', ['verify.mjs'], {
    cwd: directory,
    stdio: 'inherit',
    timeout: 30_000,
  });
  await writeFile(
    join(directory, 'verify.mts'),
    `import { runCli } from '@attest/cli';
import { createAgentRunner } from '@attest/client';
import { serveAgentRunner } from '@attest/client/node';
import { createPiHandler } from '@attest/client/pi';
import { justBashIsolation } from '@attest/executor';
import { createApiClient } from '@attest/api/client';
export * as contracts from '@attest/contracts';
export * as core from '@attest/core';
export * as store from '@attest/local/store';
export * as runtime from '@attest/runtime';
export * as web from '@attest/web/embedded';
export { runCli, createAgentRunner, serveAgentRunner, createPiHandler, justBashIsolation, createApiClient };
`,
  );
  execFileSync(
    'node',
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      'false',
      '--target',
      'es2023',
      '--module',
      'nodenext',
      'verify.mts',
    ],
    { cwd: directory, stdio: 'inherit', timeout: 60_000 },
  );

  await writeFile(
    join(directory, 'verify.cjs'),
    "require('node:assert/strict').equal(typeof require('@attest/contracts').parseWithSchema, 'function');\n",
  );
  execFileSync('node', ['verify.cjs'], { cwd: directory, stdio: 'inherit', timeout: 30_000 });
};

/** Checks both clean CLI installs before adding the standalone public packages for SDK checks. */
const checkRelease = async (): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-consumer-'));

  try {
    const pnpm = spawnSync('pnpm', ['--version'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30_000,
    });

    if (pnpm.error || pnpm.status !== 0)
      throw new Error('release:check requires a working pnpm on PATH.', { cause: pnpm.error });

    const { version } = parseManifest(
      await readFile(join(root, 'packages/cli/package.json'), 'utf8'),
    );

    const registry = await startReleaseRegistry(join(root, 'dist/release'));

    try {
      for (const manager of ['npm', 'pnpm'] as const) {
        const project = join(directory, manager);
        await mkdir(project);
        await writeFile(join(project, 'package.json'), '{"private":true,"type":"module"}\n');
        await install(manager, project, registry.url, ['@attest/cli@alpha']);

        if (manager === 'npm') await checkQuickstart(project);
        await checkCli(project, version);
      }

      const npmProject = join(directory, 'npm');
      await install('npm', npmProject, registry.url, [
        '@attest/client@alpha',
        '@attest/schemas@alpha',
        '@types/node@22',
        'effect@4.1.2',
      ]);
      await checkPublicPackages(npmProject);
      console.log(
        `Release ${version} passed npm and pnpm installation, evaluation, reports, SQLite, dashboard and public API checks.`,
      );
    } finally {
      await registry.close();
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};

await checkRelease();
