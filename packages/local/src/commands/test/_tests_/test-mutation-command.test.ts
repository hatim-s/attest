import { valueFromExit } from '../../../internal/effect-exit.js';
import * as Effect from 'effect/Effect';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseWithSchemaSync,
  CASE_SCHEMA_ID,
  COMMAND_REQUEST_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  datasetResourceSchema,
  projectManifestSchema,
} from '@attest/contracts';
import { contentHash } from '@attest/core';
import { describe, expect, it, onTestFinished } from 'vitest';

import { LocalError } from '../../../errors/index.js';
import { writeFixtureProject } from '../../../_tests_/support/project-transaction.js';
import { loadProject } from '../../../project/project-loader/index.js';
import { readCommandRequest } from '../../shared/command-request.js';
import type { TestAuthoringCommand } from '../test-mutation-types.js';
import { runTestMutationCommand } from '../test-mutation-command.js';

const schema = COMMAND_REQUEST_SCHEMA_ID;

const createProject = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'attest-test-mutation-'));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  await writeFixtureProject(root);

  return root;
};

/** Reads every project file so a rejected mutation can be proven write-free. */
const snapshotProject = async (root: string): Promise<Record<string, string>> => {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const snapshot: Record<string, string> = {};

  for (const entry of entries.filter((item) => item.isFile())) {
    const path = join(entry.parentPath, entry.name);
    snapshot[path] = await readFile(path, 'base64');
  }

  return snapshot;
};

const writeSource = async (root: string, name: string, contents: string): Promise<string> => {
  const path = join(root, name);
  await writeFile(path, contents);

  return path;
};

const mutate = (root: string, request: TestAuthoringCommand) =>
  Effect.runPromiseExit(
    runTestMutationCommand({
      project: root,
      readImportStdin: () => {
        throw new LocalError('cli_usage', 'stdin must not be read');
      },
      readStdin: () => Promise.reject(new LocalError('cli_usage', 'stdin must not be read')),
      request,
      workingDirectory: root,
    }),
  ).then((exit) => valueFromExit(exit));

const addTest = (root: string, id: string) =>
  mutate(root, {
    schema,
    command: 'test.add',
    test: {
      schema: TEST_RESOURCE_SCHEMA_ID,
      id,
      name: id,
      agent_id: 'support',
      cases: [],
      datasets: [],
      metrics: [],
    },
  });

const addEmptyDataset = (root: string, testId: string, datasetId: string) =>
  mutate(root, {
    schema,
    command: 'test.dataset.add',
    test_id: testId,
    dataset: {
      schema: DATASET_SCHEMA_ID,
      case_schema: CASE_SCHEMA_ID,
      id: datasetId,
      name: datasetId,
      case_count: 0,
    },
  });

const importDataset = (
  root: string,
  options: { datasetId: string; source: string; testId: string },
  extra: Partial<Extract<TestAuthoringCommand, { command: 'test.dataset.import' }>> = {},
) =>
  mutate(root, {
    schema,
    command: 'test.dataset.import',
    test_id: options.testId,
    source: options.source,
    dataset_id: options.datasetId,
    import: {},
    ...extra,
  });

const addCase = (root: string, testId: string, id: string) =>
  mutate(root, { schema, command: 'test.case.add', test_id: testId, case: { id, input: id } });

describe('runTestMutationCommand', { timeout: 20_000 }, () => {
  it('rejects a test whose agent does not exist without writing', async () => {
    const root = await createProject();
    const before = await snapshotProject(root);
    await expect(
      mutate(root, {
        schema,
        command: 'test.add',
        test: {
          schema: TEST_RESOURCE_SCHEMA_ID,
          id: 'broken',
          name: 'broken',
          agent_id: 'missing',
          cases: [],
          datasets: [],
          metrics: [],
        },
      }),
    ).rejects.toMatchObject({
      code: 'resource_not_found',
      message: 'Agent missing was not found.',
      path: '/test/agent_id',
    });
    expect(await snapshotProject(root)).toEqual(before);
  });

  it('generates the same case id for direct and dataset imports and keeps it across a dataset rename', async () => {
    const root = await createProject();

    const source = await writeSource(
      root,
      'native.json',
      JSON.stringify([{ input: { prompt: 'same' }, expected: 'ok' }]),
    );

    await addTest(root, 'direct');
    await addTest(root, 'dataset-owner');
    await mutate(root, {
      schema,
      command: 'test.case.import',
      test_id: 'direct',
      source,
      import: {},
    });
    await importDataset(root, { datasetId: 'native', source, testId: 'dataset-owner' });
    await mutate(root, {
      schema,
      command: 'test.dataset.rename',
      dataset_id: 'native',
      new_id: 'native-renamed',
    });

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    const directId = loaded.tests.find(({ id }) => id === 'direct')?.cases[0]?.id;
    expect(directId).toBeDefined();
    expect(
      loaded.datasets.find(({ metadata }) => metadata.id === 'native-renamed')?.cases[0]?.id,
    ).toBe(directId);
    expect(loaded.tests.find(({ id }) => id === 'dataset-owner')?.datasets).toEqual([
      { dataset_id: 'native-renamed' },
    ]);
  });

  it('reports every case collision when attaching a dataset', async () => {
    const root = await createProject();

    const source = await writeSource(
      root,
      'collisions.jsonl',
      '{"id":"collision-one","input":1}\n{"id":"collision-two","input":2}\n',
    );

    await addTest(root, 'holding');
    await importDataset(root, { datasetId: 'collisions', source, testId: 'holding' });
    await addCase(root, 'refund', 'collision-one');
    await addCase(root, 'refund', 'collision-two');
    const before = await snapshotProject(root);

    await expect(
      mutate(root, {
        schema,
        command: 'test.dataset.attach',
        test_id: 'refund',
        dataset_id: 'collisions',
      }),
    ).rejects.toMatchObject({
      code: 'project_invalid',
      details: { diagnostics: [expect.any(Object), expect.any(Object)] },
    });
    expect(await snapshotProject(root)).toEqual(before);
  });

  it('detaches and reattaches a dataset with tags without copying its rows', async () => {
    const root = await createProject();
    await addEmptyDataset(root, 'refund', 'empty');
    await mutate(root, {
      schema,
      command: 'test.dataset.detach',
      test_id: 'refund',
      dataset_id: 'empty',
    });
    await mutate(root, {
      schema,
      command: 'test.dataset.attach',
      test_id: 'refund',
      dataset_id: 'empty',
      tags: ['smoke'],
    });

    const loaded = await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
      valueFromExit(exit),
    );

    expect(loaded.datasets.find(({ metadata }) => metadata.id === 'empty')?.cases).toEqual([]);
    expect(loaded.tests[0]?.cases).toEqual([]);
    expect(loaded.tests[0]?.datasets).toEqual([
      { dataset_id: 'refunds' },
      { dataset_id: 'empty', tags: ['smoke'] },
    ]);
  });

  it('diffs a direct-case removal by case id instead of array position', async () => {
    const root = await createProject();

    for (const id of ['case-one', 'case-two', 'case-three']) await addCase(root, 'refund', id);

    const preview = await mutate(root, {
      schema,
      command: 'test.case.remove',
      test_id: 'refund',
      case_id: 'case-one',
      dry_run: true,
    });

    const testUpdate = preview.result.operations.find(
      ({ resource }) => resource.type === 'test' && resource.id === 'refund',
    );

    expect(testUpdate?.changes).toContainEqual(
      expect.objectContaining({ change: 'remove', path: '/cases/case-one' }),
    );
    expect(testUpdate?.changes.some(({ path }) => /^\/cases\/\d/u.test(path))).toBe(false);
  });

  it('rejects a direct import that collides with an attached case before writing', async () => {
    const root = await createProject();
    await addTest(root, 'target');

    const datasetSource = await writeSource(
      root,
      'attached.jsonl',
      '{"id":"attached-id","input":"dataset"}\n',
    );

    await importDataset(root, { datasetId: 'attached', source: datasetSource, testId: 'target' });

    const directSource = await writeSource(
      root,
      'direct.json',
      '[{"id":"attached-id","input":"direct"}]',
    );

    const before = await snapshotProject(root);

    await expect(
      mutate(root, {
        schema,
        command: 'test.case.import',
        test_id: 'target',
        source: directSource,
        import: {},
      }),
    ).rejects.toMatchObject({
      code: 'project_invalid',
      details: { diagnostics: [{ code: 'resolved_case_collision' }] },
    });
    expect(await snapshotProject(root)).toEqual(before);
  });

  it('checks dataset import collisions only against cases the target attachment tags select', async () => {
    const root = await createProject();
    await addTest(root, 'filtered-target');
    await addCase(root, 'filtered-target', 'collision-id');
    await addEmptyDataset(root, 'filtered-target', 'filtered');
    await mutate(root, {
      schema,
      command: 'test.dataset.detach',
      test_id: 'filtered-target',
      dataset_id: 'filtered',
    });
    await mutate(root, {
      schema,
      command: 'test.dataset.attach',
      test_id: 'filtered-target',
      dataset_id: 'filtered',
      tags: ['billing'],
    });

    const source = await writeSource(
      root,
      'filtered.json',
      '[{"id":"collision-id","input":"dataset","tags":["support"]}]',
    );

    const imported = await importDataset(
      root,
      { datasetId: 'filtered', source, testId: 'filtered-target' },
      { import: { on_conflict: 'update' } },
    );

    expect(imported.result.committed).toBe(true);
  });

  it('keeps dataset import results deterministic and binds the manifest to the real timestamp', async () => {
    const root = await createProject();
    const source = await writeSource(root, 'stable.jsonl', '{"input":{"prompt":"same bytes"}}\n');
    const target = { datasetId: 'stable', source, testId: 'refund' };

    const first = await importDataset(root, target, { dry_run: true });
    const second = await importDataset(root, target, { dry_run: true });
    expect(second).toEqual(first);

    const beforeCommit = Date.now();
    const committed = await importDataset(root, target);
    const afterCommit = Date.now();
    expect(committed.projectHashAfter).toBe(first.projectHashAfter);
    expect(committed.result.operations).toEqual(first.result.operations);

    const metadata = parseWithSchemaSync(
      datasetResourceSchema,
      JSON.parse(await readFile(join(root, 'attest/datasets/stable.meta.json'), 'utf8')),
    );

    const importedAt = Date.parse(metadata.provenance?.imported_at ?? '');
    expect(importedAt).toBeGreaterThanOrEqual(beforeCommit);
    expect(importedAt).toBeLessThanOrEqual(afterCommit);

    const manifest = parseWithSchemaSync(
      projectManifestSchema,
      JSON.parse(await readFile(join(root, 'attest.project.json'), 'utf8')),
    );

    expect(
      manifest.resources.datasets.find(({ id }) => id === 'stable')?.metadata_content_hash,
    ).toBe(contentHash(metadata));
  });

  it('updates keyed dataset rows in order, keeps absent rows, and records provenance', async () => {
    const root = await createProject();
    const source = join(root, 'incremental.csv');
    const target = { datasetId: 'incremental', source, testId: 'refund' };

    const update = {
      import: {
        mapping: [{ destination: 'input', source: 'prompt' }],
        key: 'external_id',
        on_conflict: 'update' as const,
      },
    };

    await writeFile(source, 'external_id,prompt\none,old\ntwo,preserved\n');
    await importDataset(root, target, update);

    const initial = (
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      )
    ).datasets.find(({ metadata }) => metadata.id === 'incremental')?.cases;

    await writeFile(source, 'external_id,prompt\none,new\nthree,added\n');
    const updated = await importDataset(root, target, update);
    const counts = { inserted: 1, read: 2, skipped: 0, updated: 1 };
    expect(updated.result).toMatchObject({ import: { counts } });

    const dataset = (
      await Effect.runPromiseExit(loadProject({ project: root })).then((exit) =>
        valueFromExit(exit),
      )
    ).datasets.find(({ metadata }) => metadata.id === 'incremental');

    expect(dataset?.cases).toEqual([
      { id: initial?.[0]?.id, input: 'new' },
      initial?.[1],
      expect.objectContaining({ input: 'added' }),
    ]);
    expect(dataset?.metadata.provenance).toMatchObject({
      source_type: 'csv',
      key_field: 'external_id',
      mapping: [{ destination: 'input', source: 'prompt' }],
      counts,
    });
    expect(JSON.stringify(updated)).not.toContain(source);
    expect(JSON.stringify(dataset)).not.toContain(source);
  });

  it('refuses shared dataset updates without on_conflict and confirmation', async () => {
    const root = await createProject();
    await addTest(root, 'shared-owner');
    await addTest(root, 'shared-reader');
    await addEmptyDataset(root, 'shared-owner', 'shared');
    await mutate(root, {
      schema,
      command: 'test.dataset.attach',
      test_id: 'shared-reader',
      dataset_id: 'shared',
    });
    const source = await writeSource(root, 'shared.jsonl', '{"id":"shared-case","input":"v"}\n');
    const target = { datasetId: 'shared', source, testId: 'shared-owner' };
    const update = { import: { on_conflict: 'update' as const } };
    const affected = ['shared-owner', 'shared-reader'];
    const before = await snapshotProject(root);

    await expect(importDataset(root, target)).rejects.toMatchObject({ code: 'project_invalid' });
    await expect(importDataset(root, target, update)).rejects.toMatchObject({
      code: 'cli_missing_input',
      details: { affected_test_ids: affected },
    });
    expect(await snapshotProject(root)).toEqual(before);

    const preview = await importDataset(root, target, { ...update, dry_run: true });
    expect(preview.result).toMatchObject({ affected_test_ids: affected, committed: false });
    const confirmed = await importDataset(root, target, { ...update, yes: true });
    expect(confirmed.result).toMatchObject({ affected_test_ids: affected, committed: true });

    await addTest(root, 'shared-new');

    const newConsumer = await importDataset(
      root,
      { ...target, testId: 'shared-new' },
      { ...update, yes: true },
    );

    expect(newConsumer.result.affected_test_ids).toEqual(['shared-new', ...affected]);
  });

  it('rejects a confirmed import whose preview hash went stale after a concurrent attachment', async () => {
    const root = await createProject();
    await addTest(root, 'race-owner');
    await addTest(root, 'race-reader');
    await addEmptyDataset(root, 'race-owner', 'race');
    const source = await writeSource(root, 'race.jsonl', '{"id":"race-case","input":"late"}\n');
    const target = { datasetId: 'race', source, testId: 'race-owner' };
    const update = { import: { on_conflict: 'update' as const } };

    const preview = await importDataset(root, target, { ...update, dry_run: true });
    await mutate(root, {
      schema,
      command: 'test.dataset.attach',
      test_id: 'race-reader',
      dataset_id: 'race',
    });
    const afterAttachment = await snapshotProject(root);

    await expect(
      importDataset(root, target, {
        ...update,
        if_project_hash: preview.projectHashBefore ?? undefined,
        yes: true,
      }),
    ).rejects.toMatchObject({ code: 'project_changed' });
    expect(await snapshotProject(root)).toEqual(afterAttachment);
  });

  it('refuses a check that no case has an expected value for, and lists the cases that lack one', async () => {
    const root = await createProject();
    const none = await writeSource(root, 'none.jsonl', '{"id":"a","input":"x"}\n');

    const cases = Array.from({ length: 8 }, (_unused, index) => ({
      id: `c${index}`,
      input: `x${index}`,
    }));

    const some = await writeSource(
      root,
      'some.jsonl',
      cases
        .map((entry, index) => JSON.stringify(index === 0 ? { ...entry, expected: 'y' } : entry))
        .join('\n'),
    );

    const addChecked = (source: string) =>
      mutate(root, {
        schema,
        command: 'test.add',
        test: {
          schema: TEST_RESOURCE_SCHEMA_ID,
          id: 'checked',
          name: 'checked',
          agent_id: 'support',
          cases: [],
          datasets: [],
          metrics: [],
        },
        case_import: { source, options: {} },
        check: 'output-equals',
      });

    const empty = await writeSource(root, 'empty.csv', 'input,expected\nx,\n');
    const before = await snapshotProject(root);
    await expect(addChecked(empty)).rejects.toMatchObject({ path: '/check' });
    await expect(addChecked(none)).rejects.toMatchObject({
      code: 'project_invalid',
      path: '/check',
    });
    expect(await snapshotProject(root)).toEqual(before);

    const added = await addChecked(some);
    expect(added.result.committed).toBe(true);
    const warning = added.warnings?.find(({ code }) => code === 'expected_value_missing');
    expect(warning?.message).toContain('7 of 8 cases');
    expect(warning?.message).toContain('c1, c2, c3, c4, c5, and 2 more');
  });

  it('takes an empty string in JSON as an expected value', async () => {
    const root = await createProject();
    await writeSource(root, 'blank.json', '[{"id":"blank","input":"","expected":""}]');

    const added = await mutate(root, {
      schema,
      command: 'test.add',
      test: {
        schema: TEST_RESOURCE_SCHEMA_ID,
        id: 'silent',
        name: 'silent',
        agent_id: 'support',
        cases: [],
        datasets: [],
        metrics: [],
      },
      case_import: { source: 'blank.json', options: {} },
      check: 'output-equals',
    });

    expect(added.warnings ?? []).toEqual([]);
  });

  it('refuses to attach a dataset twice', async () => {
    const root = await createProject();
    await addTest(root, 'owner');
    await addEmptyDataset(root, 'owner', 'shared');

    await expect(
      mutate(root, {
        schema,
        command: 'test.dataset.attach',
        test_id: 'owner',
        dataset_id: 'shared',
      }),
    ).rejects.toMatchObject({ code: 'project_invalid', path: '/dataset_id' });
  });

  it('keeps the request path and its contents out of a malformed request error', async () => {
    const root = await createProject();
    const secret = 'super-secret-auth-token';
    const requestPath = await writeSource(root, 'request.json', `{not-json:${secret}}`);

    const error: unknown = await Effect.runPromiseExit(
      readCommandRequest('test.add', requestPath, {
        readStdin: () => Promise.reject(new LocalError('cli_usage', 'stdin must not be read')),
        workingDirectory: root,
      }),
    )
      .then((exit) => valueFromExit(exit))
      .catch((cause: unknown) => cause);

    if (!(error instanceof LocalError)) throw new Error('Expected a LocalError.');
    expect(error.code).toBe('cli_usage');
    const { details, hint, message, path } = error;
    const rendered = JSON.stringify({ details, hint, message, path });
    expect(rendered).not.toContain(secret);
    expect(rendered).not.toContain(requestPath);
  });
});
