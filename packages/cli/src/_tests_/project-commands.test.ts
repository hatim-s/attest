import { valueFromExit } from '@tasdiq/local';
import * as Effect from 'effect/Effect';
import { access, mkdir, readFile, readdir, readlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';

import { isJsonObject, isJsonValue, type JsonValue } from '@tasdiq/contracts';
import { DEFAULT_PAGE_LIMIT } from '@tasdiq/core/records';
import { applyProjectMutation, loadProject } from '@tasdiq/local/project';
import { openStore, withStoreScope } from '@tasdiq/local/store';
import { describe, expect, it } from 'vitest';

import {
  createFixtureProject,
  runCommand,
  runJson,
  temporaryDirectory,
  runHelp,
} from './support/cli-test-support.js';
import { fixtureAgent, projectResources } from './support/project-fixture.js';

const hasSourceDiagnostics = (
  value: JsonValue | undefined,
): value is { diagnostics: { source: string }[] } =>
  value !== undefined &&
  isJsonObject(value) &&
  Array.isArray(value.diagnostics) &&
  value.diagnostics.every(
    (item: JsonValue): item is { source: string } =>
      isJsonObject(item) && typeof item.source === 'string',
  );

describe('project commands', () => {
  it('syncs edited, added, and removed resources after a write-free preview', async () => {
    const root = await createFixtureProject();
    const manifest = join(root, 'tasdiq.project.json');
    const before = await readFile(manifest, 'utf8');
    const agent = fixtureAgent;
    const edited = JSON.stringify({ ...agent, name: 'Edited outside Tasdiq' });

    await writeFile(join(root, 'tasdiq/agents/support.json'), edited);
    await writeFile(
      join(root, 'tasdiq/agents/alternate.json'),
      JSON.stringify({ ...agent, id: 'alternate' }),
    );
    await unlink(join(root, 'tasdiq/tests/refund.json'));
    const dryRun = await runJson(root, ['project', 'sync', '--dry-run']);

    expect(dryRun.document).toMatchObject({
      ok: true,
      result: {
        operations: [
          { op: 'add', resource: { type: 'agent', id: 'alternate' } },
          { op: 'update', resource: { type: 'agent', id: 'support' } },
          { op: 'remove', resource: { type: 'test', id: 'refund' } },
        ],
      },
    });
    expect(await readFile(manifest, 'utf8')).toBe(before);

    const committed = await runJson(root, ['project', 'sync', '--from-json', '-'], {
      stdin: JSON.stringify({
        schema: 'tasdiq.command-request',
        command: 'project.sync',
        yes: true,
      }),
    });

    expect(committed.exitCode).toBe(0);
    expect((await runJson(root, ['project', 'validate'])).exitCode).toBe(0);
    expect(await readFile(join(root, 'tasdiq/agents/support.json'), 'utf8')).toBe(edited);
  });

  it('asks before a sync only on a terminal, and otherwise says that --yes is missing', async () => {
    const root = await createFixtureProject();
    const manifest = join(root, 'tasdiq.project.json');
    const before = await readFile(manifest, 'utf8');
    await writeFile(
      join(root, 'tasdiq/agents/support.json'),
      JSON.stringify({ ...fixtureAgent, name: 'Edited outside Tasdiq' }),
    );
    const questions: string[] = [];

    const terminal = {
      ci: false,
      inputIsTTY: true,
      outputIsTTY: true,
      prompt: (question: string) => {
        questions.push(question);

        return Promise.resolve('n');
      },
    };

    for (const [argv, interaction] of [
      [['project', 'sync'], { ...terminal, inputIsTTY: false }],
      [['project', 'sync', '--non-interactive'], terminal],
      [['project', 'sync', '--output', 'json'], terminal],
    ] as const) {
      const run = await runCommand(root, argv, { interaction });
      expect(run.exitCode).toBe(2);
      expect([...run.output, ...run.errors].join('\n')).toContain('cli_missing_input');
    }

    expect(questions).toEqual([]);
    await runCommand(root, ['project', 'sync'], { interaction: terminal });
    expect(questions).toEqual([expect.stringContaining('Accept these authored changes?')]);
    expect(await readFile(manifest, 'utf8')).toBe(before);
  });

  it('binds sync to the reviewed authored hash and diagnoses a missing dataset half', async () => {
    const root = await createFixtureProject();
    const before = await runJson(root, ['project', 'show']);
    const source = join(root, 'tasdiq/agents/support.json');
    await writeFile(source, JSON.stringify({ ...fixtureAgent, name: 'First edit' }));
    const preview = await runJson(root, ['project', 'sync', '--dry-run']);

    expect(preview.document).toMatchObject({
      ok: true,
      project_hash_before: before.document.ok ? before.document.project_hash_after : '',
    });

    if (!preview.document.ok || !preview.document.project_hash_after)
      throw new Error('Expected a sync preview hash.');

    await writeFile(source, JSON.stringify({ ...fixtureAgent, name: 'Later edit' }));

    const stale = await runJson(root, [
      'project',
      'sync',
      '--yes',
      '--if-project-hash',
      preview.document.project_hash_after,
    ]);

    expect(stale.document).toMatchObject({ error: { code: 'project_changed' } });
    await unlink(join(root, 'tasdiq/datasets/refunds.jsonl'));
    const half = await runCommand(root, ['project', 'sync', '--dry-run']);
    expect(half.exitCode).toBe(2);
    expect(half.errors.join('\n')).toContain(
      'tasdiq/datasets/refunds.jsonl: Dataset file is missing.',
    );
  });

  it('initializes, shows, validates, and lists an empty project', async () => {
    const parent = await temporaryDirectory('tasdiq-project-');
    const init = await runJson(parent, ['project', 'init', 'demo', '--name', 'Demo']);

    expect(init.exitCode).toBe(0);
    expect(init.document).toMatchObject({
      ok: true,
      command: 'project.init',
      project_hash_before: null,
      result: { committed: true, dry_run: false, project: { name: 'Demo' } },
    });

    if (!init.document.ok) throw new Error('Expected project.init success.');
    const projectRoot = join(parent, 'demo');

    const loaded = await Effect.runPromiseExit(loadProject({ project: projectRoot })).then((exit) =>
      valueFromExit(exit),
    );

    expect(init.document.project_hash_after).toBe(loaded.projectHash);

    for (const argv of [
      ['project', 'show'],
      ['project', 'validate'],
      ['list', 'agents'],
    ]) {
      expect((await runJson(projectRoot, argv)).exitCode).toBe(0);
    }
  });

  it('keeps TTY guidance and non-TTY defaults on the same normalized request path', async () => {
    const parent = await temporaryDirectory('tasdiq-project-');
    const questions: string[] = [];
    await runCommand(parent, ['project', 'init', 'guided'], {
      interaction: {
        inputIsTTY: true,
        outputIsTTY: true,
        prompt: (question) => {
          questions.push(question);

          return Promise.resolve('Guided Project');
        },
      },
    });
    expect(questions).toEqual(['Project name [guided]: ']);
    await expect(
      Effect.runPromiseExit(loadProject({ project: join(parent, 'guided') })).then((exit) =>
        valueFromExit(exit),
      ),
    ).resolves.toMatchObject({
      project: { name: 'Guided Project' },
    });

    await runCommand(parent, ['project', 'init', 'automatic']);
    await expect(
      Effect.runPromiseExit(loadProject({ project: join(parent, 'automatic') })).then((exit) =>
        valueFromExit(exit),
      ),
    ).resolves.toMatchObject({
      project: { name: 'automatic' },
    });
  });

  it('accepts a complete project.init request from stdin and preserves the init alias', async () => {
    const parent = await temporaryDirectory('tasdiq-project-');

    const request = JSON.stringify({
      schema: 'tasdiq.command-request',
      command: 'project.init',
      directory: 'stdin-project',
      name: 'Stdin Project',
    });

    const stdin = await runJson(parent, ['project', 'init', '--from-json', '-'], {
      stdin: request,
    });

    expect(stdin.exitCode).toBe(0);
    expect(stdin.document).toMatchObject({
      ok: true,
      command: 'project.init',
      result: { project: { name: 'Stdin Project' } },
    });

    const alias = await runJson(parent, ['init', 'alias-project', '--name', 'Alias']);
    expect(alias.exitCode).toBe(0);
    expect(alias.document).toMatchObject({ ok: true, command: 'project.init' });

    const help = await runHelp(parent, ['init']);
    expect(help.command.alias_for).toBe('project.init');
  });

  it('reports an expected-project-hash conflict without writing', async () => {
    const parent = await temporaryDirectory('tasdiq-project-');

    const conflict = await runJson(parent, [
      'project',
      'init',
      'conflict',
      '--name',
      'Conflict',
      '--if-project-hash',
      'a'.repeat(64),
    ]);

    expect(conflict.exitCode).toBe(3);
    expect(conflict.document).toMatchObject({
      ok: false,
      command: 'project.init',
      error: { code: 'project_changed', details: { current_hash: null } },
    });
    await expect(access(join(parent, 'conflict'))).rejects.toBeDefined();

    const missing = await runJson(parent, ['project', 'validate', '--project', 'missing']);
    expect(missing.exitCode).toBe(2);
    expect(missing.document).toMatchObject({
      ok: false,
      command: 'project.validate',
      error: { code: 'project_read_failed' },
    });
  });

  it('rejects every overlapping init request source before reading stdin or writing', async () => {
    const parent = await temporaryDirectory('tasdiq-project-');
    const requestPath = join(parent, 'request.json');
    await writeFile(
      requestPath,
      JSON.stringify({
        schema: 'tasdiq.command-request',
        command: 'project.init',
        directory: 'request-project',
        name: 'Request Project',
      }),
    );

    const rejectStdin = {
      readStdin: () => Promise.reject(new Error('stdin must not be consumed on conflict')),
    };

    const cases = [
      {
        argv: ['project', 'init', 'positional', '--project', 'flag-project'],
        expected: ['--project', '<directory>'],
      },
      {
        argv: ['project', 'init', 'positional', '--from-json', requestPath],
        expected: ['<directory>'],
      },
      {
        argv: ['project', 'init', '--from-json', '-', '--name', 'Flag Name', '--dry-run'],
        expected: ['--dry-run', '--name'],
      },
    ];

    for (const { argv, expected } of cases) {
      const response = await runJson(parent, argv, { interaction: rejectStdin });
      expect(response.exitCode).toBe(2);
      expect(response.document).toMatchObject({
        error: { code: 'cli_usage', details: { conflicting_fields: expected } },
      });
    }

    expect((await readdir(parent)).sort()).toEqual(['request.json']);

    const help = await runHelp(parent, ['project', 'init']);
    expect(help.command.constraints).toContain(
      '--from-json replaces every other argument and option except --project, --output, --non-interactive.',
    );
  });

  it('lists and shows canonical resources, then returns aggregate validation diagnostics', async () => {
    const root = await createFixtureProject();

    const list = await runJson(root, ['list', 'agents']);
    expect(list.document).toMatchObject({
      result: { items: [{ id: 'support', transport: 'native_cli' }] },
    });
    const show = await runJson(root, ['show', 'agent', 'support']);
    expect(show.document).toMatchObject({
      result: { resource: { id: 'support', name: 'Support' } },
    });
    const missing = await runJson(root, ['show', 'agent', 'missing']);
    expect(missing.exitCode).toBe(2);
    expect(missing.document).toMatchObject({ error: { code: 'resource_not_found' } });

    for (const path of ['tasdiq/agents/support.json', 'tasdiq/metrics/correct.json']) {
      const resource: unknown = JSON.parse(await readFile(join(root, path), 'utf8'));

      if (!isJsonValue(resource) || !isJsonObject(resource))
        throw new Error('Expected a JSON resource object.');
      await writeFile(
        join(root, path),
        `${JSON.stringify({ ...resource, secret: 'must-not-render' })}\n`,
      );
    }

    const validation = await runJson(root, ['project', 'validate']);
    expect(validation.exitCode).toBe(2);
    expect(validation.output.join('')).not.toContain('must-not-render');

    if (validation.document.ok) throw new Error('Expected project validation failure.');
    expect(validation.document.error.code).toBe('project_invalid');

    const details = validation.document.error.details;

    if (!hasSourceDiagnostics(details)) throw new Error('Expected source diagnostics.');
    const { diagnostics } = details;

    const sources = diagnostics.map(({ source }) => source);
    expect(sources).toEqual([...sources].sort());
    expect(sources).toEqual(
      expect.arrayContaining(['tasdiq/agents/support.json', 'tasdiq/metrics/correct.json']),
    );
  });

  it('redacts authored transport credentials from human and JSON resource output', async () => {
    const root = await createFixtureProject();

    let candidate = projectResources(
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      ),
    );

    candidate = {
      ...candidate,
      agents: candidate.agents.map((entry, index) =>
        index === 0
          ? {
              ...candidate.agents[0]!,
              transport: {
                kind: 'http',
                lifecycle: 'external',
                response_mode: 'mapped',
                request: {
                  url: 'https://user:authored-url-password@example.test/invoke?token=authored-url-token',
                  method: 'POST',
                  headers: { Authorization: 'Bearer authored-agent-secret' },
                  query: { api_key: 'authored-query-secret' },
                },
                extraction: { result_pointer: '/result' },
              },
            }
          : entry,
      ),
    };
    candidate = {
      ...candidate,
      agents: [
        ...candidate.agents,
        {
          ...structuredClone(candidate.agents[0]!),
          id: 'worker',
          name: 'Worker',
          transport: {
            kind: 'native_cli',
            lifecycle: 'per_case',
            argv: ['node', 'authored-argv-secret'],
          },
          redaction: { argv_positions: [1] },
        },
      ],
    };
    await Effect.runPromiseExit(applyProjectMutation({ candidate, projectRoot: root })).then(
      (exit) => valueFromExit(exit),
    );

    const human = await runCommand(root, ['show', 'agent', 'support']);
    const json = await runJson(root, ['show', 'agent', 'worker']);

    for (const response of [human, json]) {
      expect(response.exitCode).toBe(0);
      const output = response.output.join('\n');
      expect(output).toContain('[REDACTED]');
      expect(output).not.toMatch(/authored-(?:agent|query|argv)-secret|authored-url-/u);
    }
  });

  it('lists runs beyond the first page', async () => {
    const root = await createFixtureProject();
    await mkdir(join(root, '.tasdiq'));
    const ids: string[] = [];
    valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openStore(join(root, '.tasdiq', 'runs.db'), owner);

            for (let index = 0; index <= DEFAULT_PAGE_LIMIT; index += 1) {
              const run = yield* store.runs.createRun({
                schemaId: 'tasdiq.project',
                configHash: 'hash',
                configJson: '{}',
              });

              ids.push(run.id);
            }
          }),
        ),
      ),
    );

    const listed = await runJson(root, ['list', 'runs']);
    expect(listed.exitCode).toBe(0);
    expect(listed.document).toMatchObject({
      ok: true,
      result: { resource_type: 'run', items: [...ids].reverse().map((id) => ({ run_id: id })) },
    });
  });

  it('repairs a run with a dead owner when listing run history', async () => {
    const root = await createFixtureProject();
    const registry = join(root, '.tasdiq', 'eval-runs');
    await mkdir(registry, { recursive: true });

    const run = valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openStore(join(root, '.tasdiq', 'runs.db'), owner);

            return yield* store.runs.createRun({
              schemaId: 'tasdiq.project',
              configHash: 'hash',
              configJson: '{}',
            });
          }),
        ),
      ),
    );

    const namespace =
      process.platform === 'linux'
        ? {
            boot_id: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
            pid_namespace: await readlink('/proc/self/ns/pid'),
          }
        : {};

    await writeFile(
      join(registry, `${run.id}.json`),
      JSON.stringify({
        ...namespace,
        run_id: run.id,
        token: 'dead-owner-test',
        hostname: hostname(),
        pid: 2_147_483_647,
      }),
    );

    const result = await runCommand(root, ['list', 'runs', '--output', 'json']);

    expect(result.exitCode).toBe(0);
    expect(result.errors.join('\n')).toContain(run.id);
    expect(JSON.parse(result.output[0] ?? '')).toMatchObject({
      ok: true,
      result: { items: [{ run_id: run.id, status: 'failed', reason: { code: 'interrupted' } }] },
    });
    const shown = await runJson(root, ['show', 'run', run.id]);
    expect(shown.document).toMatchObject({
      ok: true,
      result: { resource: { status: 'failed', reason: { code: 'interrupted' } } },
    });
  });

  it('writes JUnit outside the project for an explicit CLI path', async () => {
    const root = await createFixtureProject();
    await mkdir(join(root, 'src'));
    await writeFile(
      join(root, 'src', 'agent.mjs'),
      `
      for await (const chunk of process.stdin) {}
      process.stdout.write(JSON.stringify({protocol: 'tasdiq.agent-invocation', output: 'expected'}));
    `,
    );
    const external = await temporaryDirectory('tasdiq-junit-output-');
    const path = join(external, 'report.xml');

    const result = await runCommand(root, ['eval', 'run', 'refund', '--junit', path]);

    expect(result.exitCode).toBe(0);
    expect(result.output.join('\n')).toContain(`JUnit file: ${path}`);
    expect(await readFile(path, 'utf8')).toContain('<testsuite');
  });

  it('says what to do after a run whose cases cannot pass on a second try', async () => {
    const root = await createFixtureProject({
      kind: 'mapped_cli',
      lifecycle: 'per_case',
      argv: [process.execPath, '-e', '', '{{input/missing}}'],
      stdout: 'text',
    });

    const { document, exitCode } = await runJson(root, [
      'eval',
      'run',
      'refund',
      '--junit',
      'r.xml',
    ]);

    expect(exitCode).toBe(4);
    expect(document).toMatchObject({
      error: { code: 'run_failed', retryable: false, details: { junit_path: 'r.xml' } },
    });
    expect(document).toHaveProperty(
      'error.hint',
      expect.stringMatching(
        /^Another run would fail the same way\. Run `tasdiq show case \S+ --test refund --run \w{26}` /u,
      ),
    );
  });

  it('inspects runs without creating or changing project-local store files', async () => {
    const root = await createFixtureProject();
    expect((await runJson(root, ['list', 'runs'])).exitCode).toBe(0);
    await expect(access(join(root, '.tasdiq'))).rejects.toBeDefined();

    const storePath = join(root, '.tasdiq', 'runs.db');
    await mkdir(join(root, '.tasdiq'));

    const run = valueFromExit(
      await Effect.runPromiseExit(
        withStoreScope((owner) =>
          Effect.gen(function* () {
            const store = yield* openStore(storePath, owner);

            return yield* store.runs.createRun({
              schemaId: 'tasdiq.project',
              configHash: 'safe-hash',
              configJson: '{"secret":"must-not-render"}',
            });
          }),
        ),
      ),
    );

    const show = await runJson(root, ['show', 'run', run.id]);
    expect(show.exitCode).toBe(0);
    expect(show.output.join('')).not.toContain('must-not-render');
  });
});
