import { valueFromExit } from '@attest/local';
import * as Effect from 'effect/Effect';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  COMMAND_REQUEST_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  cliResultSchema,
  type CommandRequest,
} from '@attest/contracts';
import { loadProject } from '@attest/local/project';
import { describe, expect, it } from 'vitest';

import {
  createFixtureProject,
  runCommand,
  runJson,
  snapshotTree,
  runHelp,
} from '../../../_tests_/support/cli-test-support.js';
import { fixtureAgent } from '../../../_tests_/support/project-fixture.js';

const addTestRequest = (id: string): Extract<CommandRequest, { command: 'test.add' }> => ({
  schema: COMMAND_REQUEST_SCHEMA_ID,
  command: 'test.add',
  test: {
    schema: TEST_RESOURCE_SCHEMA_ID,
    id,
    name: id,
    agent_id: fixtureAgent.id,
    cases: [],
    datasets: [],
    metrics: [],
  },
});

/** A TTY terminal that answers every prompt with `answer(question)`. */
const promptingTerminal = (answer: (question: string) => string) => ({
  inputIsTTY: true,
  outputIsTTY: true,
  prompt: (question: string) => Promise.resolve(answer(question)),
});

describe('CLI test, case, dataset, and import authoring', { timeout: 20_000 }, () => {
  it('edits one gate limit without resetting the other and parses percent exactly', async () => {
    const root = await createFixtureProject();
    expect((await runJson(root, ['test', 'edit', 'refund', '--max-failures', '2'])).exitCode).toBe(
      0,
    );
    expect(
      (await runJson(root, ['test', 'edit', 'refund', '--min-pass-rate', '7.2%'])).exitCode,
    ).toBe(0);
    const shown = await runJson(root, ['show', 'test', 'refund']);
    expect(shown.document).toMatchObject({
      result: { resource: { pass_gate: { minimum_pass_rate: 0.072, maximum_failed_cases: 2 } } },
    });

    const invalid = await runJson(root, ['test', 'edit', 'refund', '--min-pass-rate', '85']);
    expect(invalid.document).toMatchObject({
      error: { message: '--min-pass-rate must be 0 to 1 or a percentage. Did you mean 85%?' },
    });
  });

  it('edits settings and metrics while keeping direct cases and dataset attachments', async () => {
    const root = await createFixtureProject();

    const setup = [
      ['agent', 'add', 'alternate', '--native-command', 'node alternate.mjs'],
      ['metric', 'add', 'format', '--preset', 'output-equals'],
      ['metric', 'add', 'details', '--preset', 'output-equals'],
      ['test', 'case', 'add', 'refund', 'direct', '--input', '"example"'],
    ];

    for (const argv of setup) expect((await runJson(root, argv)).exitCode).toBe(0);

    const initial = await Effect.runPromiseExit(loadProject({ project: root })).then(valueFromExit);

    const stdin = JSON.stringify({
      schema: COMMAND_REQUEST_SCHEMA_ID,
      command: 'test.edit',
      test_id: 'refund',
      if_project_hash: initial.projectHash,
      turn_writer: { agent_id: 'support' },
      defaults: { retries: 2 },
    } satisfies Extract<CommandRequest, { command: 'test.edit' }>);

    expect((await runJson(root, ['test', 'edit', '--from-json', '-'], { stdin })).exitCode).toBe(0);

    const edit = [
      'test',
      'edit',
      'refund',
      '--agent',
      'alternate',
      '--name',
      'Refunds',
      '--add-metric',
      'format',
      '--add-metric',
      'details',
      '--remove-metric',
      'correct',
    ];

    const before = await snapshotTree(root);
    const preview = await runJson(root, [...edit, '--dry-run']);

    expect(preview.document).toMatchObject({ result: { committed: false, dry_run: true } });
    expect(
      (await runJson(root, [...edit, '--if-project-hash', initial.projectHash])).document,
    ).toMatchObject({ error: { code: 'project_changed' } });
    expect(await snapshotTree(root)).toEqual(before);
    expect((await runJson(root, edit)).exitCode).toBe(0);

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then(valueFromExit);

    expect(loaded.tests[0]).toEqual({
      ...initial.tests[0],
      agent_id: 'alternate',
      name: 'Refunds',
      metrics: [{ metric_id: 'format' }, { metric_id: 'details' }],
      turn_writer: { agent_id: 'support' },
      defaults: { retries: 2 },
    });
    expect(loaded.datasets).toEqual(initial.datasets);
  });

  it('rejects no-op edits, conflicting metric edits, and unknown ids without writing', async () => {
    const root = await createFixtureProject();

    expect(
      (await runJson(root, ['metric', 'add', 'unattached', '--preset', 'output-equals'])).exitCode,
    ).toBe(0);

    const before = await snapshotTree(root);

    const cases = [
      { args: ['refund'], code: 'cli_usage', message: 'No changes to test refund.' },
      {
        args: ['refund', '--add-metric', 'correct'],
        code: 'project_invalid',
        message: 'Metric correct is already attached to test refund.',
      },
      {
        args: ['refund', '--remove-metric', 'unattached'],
        code: 'project_invalid',
        message: 'Metric unattached is not attached to test refund.',
      },
      {
        args: ['refund', '--agent', 'missing'],
        code: 'resource_not_found',
        message: 'Agent missing was not found.',
      },
      {
        args: ['refund', '--add-metric', 'missing'],
        code: 'resource_not_found',
        message: 'Metric missing was not found.',
      },
      {
        args: ['refund', '--remove-metric', 'missing'],
        code: 'resource_not_found',
        message: 'Metric missing was not found.',
      },
      {
        args: ['missing', '--name', 'New name'],
        code: 'resource_not_found',
        message: 'Test missing was not found.',
      },
    ];

    for (const { args, code, message } of cases) {
      expect((await runJson(root, ['test', 'edit', ...args])).document).toMatchObject({
        ok: false,
        error: { code, message },
      });
    }

    expect(await snapshotTree(root)).toEqual(before);
  });

  it('supports canonical test and direct-case happy paths', async () => {
    const root = await createFixtureProject();

    const commands = [
      ['test', 'add', 'smoke', '--agent', 'support'],
      ['test', 'case', 'add', 'smoke', 'ping', '--input', '{"question":"ping"}'],
    ];

    for (const argv of commands) expect((await runJson(root, argv)).exitCode).toBe(0);

    expect((await runJson(root, ['test', 'case', 'list', 'smoke'])).document).toMatchObject({
      ok: true,
      command: 'test.case.list',
      result: { resource_type: 'case', test_id: 'smoke', items: [{ id: 'ping' }] },
    });
    expect((await runJson(root, ['test', 'case', 'show', 'smoke', 'ping'])).document).toMatchObject(
      {
        ok: true,
        result: {
          resource_type: 'case',
          test_id: 'smoke',
          resource: { id: 'ping', input: { question: 'ping' } },
        },
      },
    );

    const renames = [
      ['test', 'case', 'rename', 'smoke', 'ping', 'pong'],
      ['test', 'rename', 'smoke', 'smoke-renamed'],
      ['test', 'case', 'remove', 'smoke-renamed', 'pong', '--yes'],
      ['test', 'remove', 'smoke-renamed', '--yes'],
    ];

    for (const argv of renames) expect((await runJson(root, argv)).exitCode).toBe(0);
  });

  it('adds a test with its cases and its check in one transaction', async () => {
    const root = await createFixtureProject();
    await writeFile(join(root, 'faq.csv'), 'id,input,expected,note\nq1,hi,hi,x\nq2,yo,yo,y\n');
    await writeFile(join(root, 'odd.csv'), 'Question,Answer\nhi,hi\n');
    const addFaq = ['test', 'add', 'faq', '--agent', 'support', '--check', 'output-equals'];
    const before = await snapshotTree(root);

    const unmapped = await runJson(root, [...addFaq, '--cases', 'odd.csv']);

    expect(unmapped.document).toMatchObject({
      error: {
        path: '--cases',
        details: { file: 'odd.csv', diagnostics: [{ code: 'mapping_required' }] },
      },
    });
    expect(JSON.stringify(unmapped.document)).toContain(
      '--map input=Question --map expected=Answer',
    );
    expect(await snapshotTree(root)).toEqual(before);

    expect((await runJson(root, [...addFaq, '--cases', 'faq.csv'])).document).toMatchObject({
      result: {
        import: { counts: { inserted: 2 } },
        next_command: 'attest eval run faq',
        resource: { id: 'faq', type: 'test' },
      },
      warnings: [{ code: 'columns_ignored' }],
    });

    // The metric exists now, so a second test shares it.
    const shared = await runJson(root, ['test', 'add', 'faq-2', ...addFaq.slice(3)]);

    expect(shared.document).toMatchObject({
      result: { next_command: 'attest test case import faq-2 <file>' },
    });

    const { metrics, tests } = valueFromExit(
      await Effect.runPromiseExit(loadProject({ project: root })),
    );

    expect(metrics.filter(({ id }) => id === 'output-equals')).toHaveLength(1);
    expect(
      tests.flatMap(({ id, metrics: attached }) => (id.startsWith('faq') ? attached : [])),
    ).toEqual([{ metric_id: 'output-equals' }, { metric_id: 'output-equals' }]);
  });

  it('refuses a check whose metric id is taken by another comparison', async () => {
    const root = await createFixtureProject();
    const metric = ['metric', 'add', 'output-equals', '--preset', 'output-equals'];
    await runJson(root, [...metric, '--value', '"hi"']);

    const refused = await runJson(root, [
      ...['test', 'add', 'faq', '--agent', 'support'],
      ...['--check', 'output-equals'],
    ]);

    expect(refused.document).toMatchObject({
      ok: false,
      error: { code: 'project_invalid', path: '--check' },
    });
  });

  it('reports non-TTY missing input and rejects overlapping request sources', async () => {
    const root = await createFixtureProject();
    expect((await runJson(root, ['test', 'add', 'missing-agent'])).document).toMatchObject({
      ok: false,
      error: { code: 'cli_missing_input', path: '--agent' },
    });

    const requestPath = join(root, 'request.json');
    await writeFile(requestPath, JSON.stringify(addTestRequest('from-json')));

    for (const fields of [
      ['flag-id', '--agent', 'support'],
      [''],
      ['--agent', ''],
      ['--if-project-hash', ''],
      ['--dry-run'],
      ['--yes'],
    ]) {
      const overlap = await runJson(root, ['test', 'add', ...fields, '--from-json', requestPath]);

      expect(overlap).toMatchObject({
        exitCode: 2,
        document: {
          ok: false,
          error: { code: 'cli_usage', message: '--from-json already holds the whole request.' },
        },
      });
    }
  });

  it('publishes machine help for the tabular import surface', async () => {
    const root = await createFixtureProject();
    const { command, options } = await runHelp(root, ['test', 'case', 'import']);
    expect(command.request_schema).toBe(COMMAND_REQUEST_SCHEMA_ID);
    expect(options.get('map')).toMatchObject({ repeatable: true });
    expect(options.get('parse-json')).toMatchObject({ repeatable: true });
    expect(options.get('format')).toMatchObject({ choices: ['csv', 'json', 'jsonl'] });
    expect(command.constraints).toContain(
      '--on-conflict update needs to know which case each record is, so map id or pass --key.',
    );
  });

  it('serializes repeated human and JSON dry runs deterministically', async () => {
    const root = await createFixtureProject();
    const argv = ['test', 'add', 'deterministic', '--agent', 'support', '--dry-run'];
    const firstJson = await runJson(root, argv);
    const secondJson = await runJson(root, argv);
    expect(secondJson.output).toEqual(firstJson.output);

    const firstHuman = await runCommand(root, argv);
    const secondHuman = await runCommand(root, argv);
    expect(firstHuman.exitCode).toBe(0);
    expect(secondHuman.output).toEqual(firstHuman.output);
  });

  it('renders the same redacted import preview in human and JSON dry runs', async () => {
    const root = await createFixtureProject();
    await runJson(root, ['test', 'add', 'mapped', '--agent', 'support']);
    const source = join(root, 'mapped.csv');
    await writeFile(source, 'external_id,prompt,tags\none,hello,"[""smoke""]"\n');

    const argv = [
      'test',
      'case',
      'import',
      'mapped',
      source,
      '--map',
      'input.question=prompt',
      '--map',
      'tags=tags',
      '--parse-json',
      'tags',
      '--key',
      'external_id',
      '--on-conflict',
      'update',
      '--dry-run',
    ];

    const before = await snapshotTree(root);

    const json = await runJson(root, argv);
    expect(json.document).toMatchObject({
      ok: true,
      result: {
        committed: false,
        import: {
          counts: { inserted: 1, read: 1, skipped: 0, updated: 0 },
          preview: [{ input: { question: '<redacted:string>' }, tags: ['<redacted:string>'] }],
        },
      },
    });
    const human = (await runCommand(root, argv)).output.join('\n');
    expect(human).toContain('Import: read 1, inserted 1, updated 0, skipped 0.');
    expect(human).toContain('<redacted:string>');
    expect(human).not.toContain('hello');
    expect(await snapshotTree(root)).toEqual(before);
  });

  it('supports global common flags before the namespace with structured errors', async () => {
    const root = await createFixtureProject();

    const listed = await runCommand(root, [
      '--output',
      'json',
      '--non-interactive',
      'list',
      'tests',
    ]);

    expect(listed.exitCode).toBe(0);
    expect(listed.errors).toEqual([]);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(listed.output[0] ?? ''))).toMatchObject({
      ok: true,
      command: 'list',
    });

    const missing = await runCommand(root, [
      '--output=json',
      'test',
      'dataset',
      'attach',
      'refund',
      'absent',
    ]);

    expect(missing.exitCode).toBe(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(missing.output[0] ?? ''))).toMatchObject(
      {
        ok: false,
        command: 'test.dataset.attach',
        error: { hint: 'Existing datasets: refunds.' },
      },
    );
  });

  it('previews removals without confirmation and treats a guided no as a clean no-op', async () => {
    const root = await createFixtureProject();
    const before = await snapshotTree(root);
    expect(await runJson(root, ['test', 'remove', 'refund', '--dry-run'])).toMatchObject({
      exitCode: 0,
      document: { ok: true, result: { committed: false, dry_run: true } },
    });
    expect(await snapshotTree(root)).toEqual(before);

    const declined = await runCommand(root, ['test', 'remove', 'refund'], {
      interaction: promptingTerminal(() => 'n'),
    });

    expect(declined).toMatchObject({
      exitCode: 0,
      errors: [],
      output: ['No changes made; test refund was not removed.'],
    });
    expect(await snapshotTree(root)).toEqual(before);
  });

  it('reports attached dataset blockers before prompting with exact detach commands', async () => {
    const root = await createFixtureProject();
    let promptCount = 0;

    const removed = await runCommand(root, ['test', 'dataset', 'remove', 'refunds'], {
      interaction: promptingTerminal(() => {
        promptCount += 1;

        return 'yes';
      }),
    });

    expect(removed.exitCode).toBe(1);
    expect(promptCount).toBe(0);
    expect(removed.errors.join('\n')).toContain('attest test dataset detach refund refunds');
  });

  it('supports stdin and --from-json parity for generalized import options', async () => {
    const root = await createFixtureProject();
    const request = JSON.stringify(addTestRequest('stdin-test'));
    expect(
      (await runJson(root, ['test', 'add', '--from-json', '-'], { stdin: request })).document,
    ).toMatchObject({ ok: true, command: 'test.add' });

    const cases = '{"input":"one"}\n{"input":"two"}\n';

    const stdinImport = await runJson(
      root,
      ['test', 'case', 'import', 'stdin-test', '-', '--format', 'jsonl'],
      { stdin: cases },
    );

    expect(stdinImport.document).toMatchObject({
      ok: true,
      result: { import: { counts: { inserted: 2 } } },
    });

    const path = join(root, 'mapped-request.json');
    await writeFile(
      path,
      JSON.stringify({
        schema: COMMAND_REQUEST_SCHEMA_ID,
        command: 'test.case.import',
        test_id: 'stdin-test',
        source: '-',
        import: { format: 'csv', mapping: [{ destination: 'input', source: 'prompt' }] },
      }),
    );

    const imported = await runJson(root, ['test', 'case', 'import', '--from-json', path], {
      stdin: 'prompt\nmapped\n',
    });

    expect(imported).toMatchObject({
      exitCode: 0,
      document: {
        ok: true,
        result: {
          import: { format: 'csv', counts: { inserted: 1, read: 1 } },
        },
      },
    });
  });

  it('shows redacted aggregate import diagnostics in human mode', async () => {
    const root = await createFixtureProject();
    const source = join(root, 'invalid-private.csv');
    await writeFile(source, 'topic,secret\nbilling/../x,private-prompt\n');

    const imported = await runCommand(root, [
      'test',
      'case',
      'import',
      'refund',
      source,
      '--map',
      'folder=topic',
    ]);

    expect(imported.exitCode).toBe(1);
    const rendered = imported.errors.join('\n');
    expect(rendered).toContain('row 2, topic to /folder: ');
    expect(rendered).toContain('row 2, /input: Missing key.');
    expect(rendered).not.toContain('private-prompt');
  });

  it('previews guided imports, defaults confirmation to no, and lets --yes bypass prompts', async () => {
    const root = await createFixtureProject();
    await runJson(root, ['test', 'add', 'guided', '--agent', 'support']);
    const source = join(root, 'guided.csv');
    await writeFile(source, 'prompt\nhello\n');
    const before = await snapshotTree(root);

    const declined = await runCommand(root, ['test', 'case', 'import', 'guided', source], {
      interaction: promptingTerminal(() => ''),
    });

    expect(declined.exitCode).toBe(0);
    expect(declined.output.join('\n')).toContain('Redacted normalized preview');
    expect(declined.output).toContain('No changes made; import was not applied.');
    expect(await snapshotTree(root)).toEqual(before);

    let promptCount = 0;

    const accepted = await runCommand(
      root,
      ['test', 'case', 'import', 'guided', source, '--map', 'input=prompt', '--yes'],
      {
        interaction: promptingTerminal(() => {
          promptCount += 1;

          return 'no';
        }),
      },
    );

    expect(accepted.exitCode).toBe(0);
    expect(promptCount).toBe(0);

    const guided = (
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      )
    ).tests.find(({ id }) => id === 'guided');

    expect(guided?.cases).toHaveLength(1);
  });

  it.each(['case', 'dataset'] as const)(
    'commits the previewed %s import bytes even if the source changes at confirmation',
    async (kind) => {
      const root = await createFixtureProject();
      const source = join(root, 'preview.jsonl');
      await writeFile(source, '{"id":"previewed","input":"original"}\n');

      const result = await runCommand(
        root,
        [
          'test',
          kind,
          'import',
          'refund',
          source,
          ...(kind === 'dataset' ? ['--as', 'previewed'] : []),
        ],
        {
          interaction: {
            ...promptingTerminal(() => 'yes'),
            prompt: async () => {
              await writeFile(source, '{"id":"changed","input":"replacement"}\n');

              return 'yes';
            },
          },
        },
      );

      expect(result.exitCode).toBe(0);
      expect(result.output).toHaveLength(2);
      expect(result.output[0]).toContain('Dry run:');
      expect(result.output[1]).toContain('Imported');
      const loaded = valueFromExit(await Effect.runPromiseExit(loadProject({ project: root })));

      const cases =
        kind === 'case'
          ? loaded.tests.find(({ id }) => id === 'refund')?.cases
          : loaded.datasets.find(({ metadata }) => metadata.id === 'previewed')?.cases;

      expect(cases).toContainEqual({ id: 'previewed', input: 'original' });
      expect(cases?.some(({ id }) => id === 'changed')).toBe(false);
    },
  );

  it('rejects a guided import when the project changes after its preview', async () => {
    const root = await createFixtureProject();
    const source = join(root, 'stale.jsonl');
    await writeFile(source, '{"id":"stale","input":"value"}\n');
    let afterConcurrentChange: Record<string, string> = {};

    const result = await runCommand(root, ['test', 'case', 'import', 'refund', source], {
      interaction: {
        ...promptingTerminal(() => 'yes'),
        prompt: async () => {
          expect(
            (await runJson(root, ['test', 'add', 'concurrent', '--agent', 'support'])).exitCode,
          ).toBe(0);
          afterConcurrentChange = await snapshotTree(root);

          return 'yes';
        },
      },
    });

    expect(result.exitCode).toBe(3);
    expect(result.output).toHaveLength(1);
    expect(result.output[0]).toContain('Dry run:');
    expect(result.errors.join('\n')).toContain('project_changed');
    expect(await snapshotTree(root)).toEqual(afterConcurrentChange);
  });

  it('reads confirmed dataset import stdin once and emits one JSON result', async () => {
    const root = await createFixtureProject();
    let reads = 0;

    const result = await runJson(
      root,
      [
        'test',
        'dataset',
        'import',
        'refund',
        '-',
        '--format',
        'jsonl',
        '--as',
        'stdin-preview',
        '--yes',
      ],
      {
        interaction: {
          readImportStdin: async function* () {
            reads += 1;
            yield await Promise.resolve('{"id":"once","input":"value"}\n');
          },
        },
      },
    );

    expect(reads).toBe(1);
    expect(result).toMatchObject({
      exitCode: 0,
      document: {
        ok: true,
        command: 'test.dataset.import',
        result: { committed: true, import: { counts: { inserted: 1 } } },
      },
    });
    const loaded = valueFromExit(await Effect.runPromiseExit(loadProject({ project: root })));
    expect(loaded.datasets.find(({ metadata }) => metadata.id === 'stdin-preview')?.cases).toEqual([
      { id: 'once', input: 'value' },
    ]);
  });

  it('prints the shared dataset preview with a confirmed shared update', async () => {
    const root = await createFixtureProject();

    const setup = [
      ['test', 'add', 'shared-owner', '--agent', 'support'],
      ['test', 'add', 'shared-reader', '--agent', 'support'],
      ['test', 'dataset', 'add', 'shared-owner', 'shared'],
      ['test', 'dataset', 'attach', 'shared-reader', 'shared'],
    ];

    for (const argv of setup) expect((await runJson(root, argv)).exitCode).toBe(0);
    const source = join(root, 'shared.jsonl');
    await writeFile(source, '{"id":"shared-case","input":"value"}\n');

    const confirmed = await runCommand(root, [
      'test',
      'dataset',
      'import',
      'shared-owner',
      source,
      '--as',
      'shared',
      '--on-conflict',
      'update',
      '--yes',
    ]);

    expect(confirmed.exitCode).toBe(0);
    const human = confirmed.output.join('\n');
    expect(human).toContain('Shared dataset update preview:');
    expect(human).toContain('Dry run: would import dataset shared.');
    expect(human).toContain('Affected tests: shared-owner, shared-reader.');
    expect(human).toContain('Confirmed shared dataset update:');
  });
});
