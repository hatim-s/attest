import { distTagFor, releaseDirectory } from './release-packages.js';
import { isRecord, isString, parseCliResult, parseJson, parseManifest } from './release-json.js';
import { startReleaseRegistry } from './release-registry.js';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));

const execFileAsync = promisify(execFile);

/** Stops a hung child. A busy machine can need minutes to compile, so this is no speed check. */
const HANG_LIMIT_MS = 300_000;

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
    {
      cwd: directory,
      // An empty npm config proves that the packages install without the publisher's login.
      env: { ...process.env, NPM_CONFIG_USERCONFIG: join(directory, 'empty-npmrc') },
      timeout: HANG_LIMIT_MS,
    },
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

/** Runs a documented shell example with the installed CLI and an isolated Tasdiq home. */
const runExample = (directory: string, workingDirectory: string, commands: string): string =>
  execFileSync('sh', ['-e', '-c', commands], {
    cwd: workingDirectory,
    env: {
      ...process.env,
      TASDIQ_HOME: join(directory, 'tasdiq-home'),
      npm_config_cache: join(directory, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
    },
    encoding: 'utf8',
    timeout: HANG_LIMIT_MS,
  });

/** Runs the packed README through a passing evaluation. */
const checkQuickstart = async (directory: string): Promise<void> => {
  const readme = await readFile(join(directory, 'node_modules/@tasdiq/cli/README.md'), 'utf8');
  const quickstart = /## Quickstart[\s\S]*?```sh\n([\s\S]*?)```/.exec(readme)?.[1];
  assert(quickstart, 'Expected a quickstart in the packed CLI README.');
  const project = join(directory, 'quickstart');
  await mkdir(project);
  assert.match(runExample(directory, project, quickstart), /Result: PASS/);
};

/** Runs the native agent and programmatic CLI examples from the packed TypeScript guide. */
const checkTypeScriptGuide = async (directory: string): Promise<void> => {
  const guide = await readFile(
    join(directory, 'node_modules/@tasdiq/cli/docs/integrations/typescript.md'),
    'utf8',
  );

  const [agent, application] = [...guide.matchAll(/```typescript\n([\s\S]*?)```/g)].map(
    (match) => match[1],
  );

  const commands = /```bash\n([\s\S]*?)```/.exec(guide)?.[1];
  assert(agent && application && commands, 'Expected examples in the packed TypeScript guide.');
  const project = join(directory, 'quickstart');
  await writeFile(join(project, 'agent.ts'), agent);
  await writeFile(join(project, 'validate.ts'), application);
  const [added, probed] = runExample(directory, project, commands).trim().split('\n');
  assert.equal(parseCliResult(added ?? '').ok, true);
  assert.equal(parseCliResult(probed ?? '').ok, true);
  assert.equal(parseCliResult(runExample(directory, project, 'bun validate.ts')).ok, true);
};

/** Exercises project initialization, evaluation and reporting with the installed CLI. */
const checkCli = async (directory: string, version: string): Promise<void> => {
  const env = { ...process.env, TASDIQ_HOME: join(directory, 'tasdiq-home') };
  const cli = join(directory, 'node_modules/.bin/tasdiq');
  const projectDirectory = join(directory, 'demo');

  const runCli = (...args: string[]): string =>
    execFileSync(cli, args, { cwd: directory, encoding: 'utf8', env, timeout: HANG_LIMIT_MS });

  assert.equal(runCli('--version').trim(), version);
  assert.match(runCli('--help'), /Usage: tasdiq/);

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
    execFileSync(cli, args, {
      cwd: projectDirectory,
      encoding: 'utf8',
      env,
      timeout: HANG_LIMIT_MS,
    });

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
  projectCli('report', evaluation.result.run_id, '--output-file', 'report.html');
  assert.match(await readFile(join(projectDirectory, 'report.html'), 'utf8'), /<html/);
};

/** Compiles and runs a fixture against declarations and dependencies from the installation. */
const runConsumerFixture = async (directory: string, fixture: string): Promise<void> => {
  const source = join(root, 'scripts/fixtures', `${fixture}.ts`);
  await cp(source, join(directory, `${fixture}.ts`));
  const options = { cwd: directory, stdio: 'inherit' as const, timeout: HANG_LIMIT_MS };

  execFileSync(
    'node',
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--strict',
      '--skipLibCheck',
      'false',
      '--target',
      'es2023',
      '--module',
      'nodenext',
      `${fixture}.ts`,
    ],
    options,
  );
  execFileSync('node', [`${fixture}.js`], options);
};

/** Checks installed public runtime and declaration entry points in an npm consumer. */
const checkPublicPackages = async (directory: string): Promise<void> => {
  await runConsumerFixture(directory, 'verify-consumer');

  await writeFile(
    join(directory, 'verify.cjs'),
    "require('node:assert/strict').equal(typeof require('@tasdiq/contracts').parseWithSchema, 'function');\n",
  );
  execFileSync('node', ['verify.cjs'], {
    cwd: directory,
    stdio: 'inherit',
    timeout: HANG_LIMIT_MS,
  });
};

/** Uses the given registry, or serves the packed archives on loopback when there is none. */
const openRegistry = async (
  url: string | undefined,
): Promise<{ url: string; close: () => Promise<void> }> =>
  url === undefined ? startReleaseRegistry(releaseDirectory) : { url, close: async () => {} };

/**
 * Checks both clean CLI installs before adding the standalone public packages for SDK checks.
 * Installs the archives in dist/release, or the published packages when --registry names a registry.
 */
const checkRelease = async (): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'tasdiq-consumer-'));

  try {
    const pnpm = spawnSync('pnpm', ['--version'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: HANG_LIMIT_MS,
    });

    if (pnpm.error || pnpm.status !== 0)
      throw new Error('release:check requires a working pnpm on PATH.', { cause: pnpm.error });

    const { version } = parseManifest(
      await readFile(join(root, 'packages/cli/package.json'), 'utf8'),
    );

    const { values } = parseArgs({ options: { registry: { type: 'string' } }, strict: true });
    const registry = await openRegistry(values.registry);
    const tag = distTagFor(version);
    const specifier = (name: string): string => (tag === 'latest' ? name : `${name}@${tag}`);

    try {
      for (const manager of ['npm', 'pnpm'] as const) {
        const project = join(directory, manager);
        await mkdir(project);
        await writeFile(join(project, 'package.json'), '{"private":true,"type":"module"}\n');
        // By default pnpm avoids versions published within the last day, so name this one.
        const cli = manager === 'pnpm' ? `@tasdiq/cli@${version}` : specifier('@tasdiq/cli');
        await install(manager, project, registry.url, [cli]);

        if (manager === 'npm') await checkQuickstart(project);
        await checkCli(project, version);
      }

      const npmProject = join(directory, 'npm');
      await install('npm', npmProject, registry.url, [
        specifier('@tasdiq/client'),
        specifier('@tasdiq/contracts'),
        specifier('@tasdiq/schemas'),
        '@types/node@22',
        'effect@4.1.2',
      ]);
      await checkTypeScriptGuide(npmProject);
      await checkPublicPackages(npmProject);
      await runConsumerFixture(npmProject, 'verify-client');

      const effect3Project = join(directory, 'npm-effect3');
      await mkdir(effect3Project);
      await writeFile(join(effect3Project, 'package.json'), '{"private":true,"type":"module"}\n');
      await install('npm', effect3Project, registry.url, [specifier('@tasdiq/cli'), 'effect@3']);
      await checkCli(effect3Project, version);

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
