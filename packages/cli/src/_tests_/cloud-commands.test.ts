import * as Effect from 'effect/Effect';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type * as CloudAdapter from '@tasdiq/local/cloud';
import { parseWithSchemaSync, cliResultSchema } from '@tasdiq/contracts';
import { contentHash } from '@tasdiq/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand as executeCommand, temporaryDirectory } from './support/cli-test-support.js';

const cloud = {
  push: vi.fn<typeof CloudAdapter.pushCloudProject>().mockReturnValue(
    Effect.succeed({
      project_id: 'project',
      revision_id: 'rev',
      file_count: 0,
      metric_builds: [],
    }),
  ),
  run: vi.fn<typeof CloudAdapter.runCloud>().mockReturnValue(
    Effect.succeed({
      run: {
        id: 'run',
        project_id: 'project',
        revision_id: 'revision',
        status: 'queued',
        created_at: '2026-08-08T10:00:00.000Z',
        started_at: null,
        finished_at: null,
        cancel_requested: false,
        raw_expires_at: null,
        error_code: null,
      },
    }),
  ),
};

const services = {
  cloud: {
    authenticatedCloudClient: () =>
      Effect.succeed({
        baseUrl: 'https://cloud.example.test',
        upload: () => Effect.die(new Error('Unexpected upload.')),
        request: () => Effect.die(new Error('This command fixture should not send HTTP requests.')),
      }),
    resolveCloudProject: () =>
      Effect.succeed({
        root: process.cwd(),
        projectId: 'project',
        revisionId: 'revision',
        link: {
          schema: 'tasdiq.cloud-link.v1' as const,
          base_url: 'https://cloud.example.test',
          project_id: 'project',
          revision_id: 'revision',
          file_hashes: {},
        },
      }),
    pushCloudProject: cloud.push,
    runCloud: cloud.run,
  },
};

const runCommand = (...[root, argv, options]: Parameters<typeof executeCommand>) =>
  executeCommand(root, argv, { ...options, services });

beforeEach(() => {
  cloud.push.mockClear();
  cloud.run.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('cloud command translation', () => {
  it('reports a nonportable metric as project_invalid before sending a cloud push', async () => {
    const root = await temporaryDirectory('tasdiq-cloud-invalid-metric-');
    const home = await temporaryDirectory('tasdiq-cloud-invalid-home-');
    vi.stubEnv('TASDIQ_HOME', home);
    vi.stubEnv('TASDIQ_CLOUD_URL', 'https://cloud.example.test');
    vi.stubEnv('TASDIQ_CLOUD_TOKEN', 'atp_fixture');

    const metric = {
      schema: 'tasdiq.metric',
      id: 'custom',
      name: 'Custom',
      definition: { kind: 'exec', argv: ['./score'] },
    };

    await mkdir(join(root, 'tasdiq/metrics'), { recursive: true });
    await writeFile(join(root, 'tasdiq/metrics/custom.json'), JSON.stringify(metric));
    await writeFile(
      join(root, 'tasdiq.project.json'),
      JSON.stringify({
        schema: 'tasdiq.project',
        project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAB',
        name: 'Local',
        resources: {
          agents: [],
          tests: [],
          datasets: [],
          metrics: [
            {
              id: metric.id,
              schema: metric.schema,
              path: 'tasdiq/metrics/custom.json',
              content_hash: contentHash(metric),
            },
          ],
        },
      }),
    );
    await mkdir(join(root, '.tasdiq'));
    await writeFile(
      join(root, '.tasdiq/cloud.json'),
      JSON.stringify({
        schema: 'tasdiq.cloud-link.v1',
        base_url: 'https://cloud.example.test',
        project_id: 'project',
        file_hashes: {},
      }),
    );
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);

    const result = await executeCommand(root, [
      'cloud',
      'push',
      '--confirm-no-secrets',
      '--output',
      'json',
    ]);

    expect(result.exitCode).toBe(2);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(result.output[0]!))).toMatchObject({
      ok: false,
      error: { code: 'project_invalid', message: 'Metric custom needs a script entrypoint.' },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('requires the explicit --confirm-no-secrets flag to acknowledge a changed upload', async () => {
    const implicit = await runCommand(process.cwd(), ['cloud', 'push', '--output', 'json']);
    expect(implicit.exitCode).toBe(0);
    expect(cloud.push.mock.calls[0]?.[0]).toMatchObject({ acknowledgeNoSecrets: false });

    const explicit = await runCommand(process.cwd(), [
      'cloud',
      'push',
      '--confirm-no-secrets',
      '--output',
      'json',
    ]);

    expect(explicit.exitCode).toBe(0);
    expect(cloud.push.mock.calls[1]?.[0]).toMatchObject({ acknowledgeNoSecrets: true });
  });
  it('uses the eval selection contract, linked revision, and retained retry key', async () => {
    const result = await runCommand(process.cwd(), [
      'cloud',
      'run',
      'test-one',
      '--case',
      'case-one',
      '--tag',
      'fast',
      '--sample',
      '2',
      '--seed',
      'seed',
      '--idempotency-key',
      'retry-key',
      '--output',
      'json',
    ]);

    expect(result.exitCode).toBe(0);
    expect(cloud.run.mock.calls[0]?.[0]).toMatchObject({
      projectId: 'project',
      revisionId: 'revision',
      idempotencyKey: 'retry-key',
      request: {
        command: 'eval.run',
        test_ids: ['test-one'],
        case_ids: ['case-one'],
        tags: ['fast'],
        sample: { count: 2, seed: 'seed' },
      },
    });
    expect(result.output).toHaveLength(1);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(result.output[0]!))).toMatchObject({
      ok: true,
      command: 'cloud.run',
      result: { idempotency_key: 'retry-key', run_id: 'run' },
    });
    expect(result.errors).toEqual(['Cloud submission retry key: retry-key']);

    const conflict = await runCommand(process.cwd(), [
      'cloud',
      'run',
      'test-one',
      '--all',
      '--output',
      'json',
    ]);

    expect(conflict.exitCode).toBe(2);
    expect(cloud.run).toHaveBeenCalledTimes(1);
  });
  it('keeps cloud credentials under TASDIQ_HOME', async () => {
    const home = await temporaryDirectory('tasdiq-home-');
    vi.stubEnv('TASDIQ_HOME', home);
    const credentialPath = join(home, 'cloud', 'credentials.json');
    await mkdir(join(home, 'cloud'), { mode: 0o700 });
    await writeFile(
      credentialPath,
      JSON.stringify({
        baseUrl: 'https://cloud.example.test',
        accessToken: 'token',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      }),
      { mode: 0o600 },
    );
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true })));
    const result = await runCommand(process.cwd(), ['cloud', 'logout', '--output', 'json']);
    expect(result.exitCode).toBe(0);
    await expect(stat(credentialPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it.each([['create', '--name', 'ci'], ['list'], ['revoke', 'token-id']])(
  'refuses cloud token %s with environment credentials before HTTP',
  async (...args) => {
    const home = await temporaryDirectory('tasdiq-token-home-');
    vi.stubEnv('TASDIQ_HOME', home);
    vi.stubEnv('TASDIQ_CLOUD_URL', 'https://cloud.example.test');
    vi.stubEnv('TASDIQ_CLOUD_TOKEN', 'atp_ci');
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);
    const result = await executeCommand(home, ['cloud', 'token', ...args, '--output', 'json']);
    expect(result.exitCode).toBe(4);
    expect(parseWithSchemaSync(cliResultSchema, JSON.parse(result.output[0]!))).toMatchObject({
      ok: false,
      error: { code: 'token_scope' },
    });
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it('creates, lists and revokes tokens for the linked project without saving the secret', async () => {
  const root = await temporaryDirectory('tasdiq-token-project-');
  const home = await temporaryDirectory('tasdiq-token-home-');
  vi.stubEnv('TASDIQ_HOME', home);
  vi.stubEnv('TASDIQ_CLOUD_URL', undefined);
  vi.stubEnv('TASDIQ_CLOUD_TOKEN', undefined);
  await writeFile(join(root, 'tasdiq.project.json'), '{}');
  await mkdir(join(root, '.tasdiq'));
  await writeFile(
    join(root, '.tasdiq/cloud.json'),
    JSON.stringify({
      schema: 'tasdiq.cloud-link.v1',
      base_url: 'https://cloud.example.test',
      project_id: 'p',
      file_hashes: {},
    }),
  );
  await mkdir(join(home, 'cloud'), { mode: 0o700 });

  const credentials = JSON.stringify({
    baseUrl: 'https://cloud.example.test',
    accessToken: 'session',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });

  await writeFile(join(home, 'cloud/credentials.json'), credentials, { mode: 0o600 });
  const token = { id: 't', name: 'ci', created_at: '2026-10-21T00:00:00Z' };
  const listedToken = { ...token, revoked_at: '2026-10-21T01:00:00Z' };

  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ token, secret: 'atp_print-once' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ tokens: [listedToken] }))
    .mockResolvedValueOnce(Response.json({ tokens: [listedToken] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));

  vi.stubGlobal('fetch', fetcher);

  const created = await executeCommand(root, [
    'cloud',
    'token',
    'create',
    '--name',
    'ci',
    '--output',
    'json',
  ]);

  expect(created.exitCode).toBe(0);
  expect(created.output.join('\n').match(/atp_print-once/gu)).toHaveLength(1);
  const listed = await executeCommand(root, ['cloud', 'token', 'list', '--output', 'json']);
  expect(listed.exitCode).toBe(0);
  expect(parseWithSchemaSync(cliResultSchema, JSON.parse(listed.output[0]!))).toMatchObject({
    ok: true,
    result: { items: [{ token_id: 't', name: 'ci', revoked_at: listedToken.revoked_at }] },
  });
  const humanList = await executeCommand(root, ['cloud', 'token', 'list']);
  expect(humanList.exitCode).toBe(0);
  expect(humanList.output.join('\n')).toContain(listedToken.revoked_at);
  expect(
    await executeCommand(root, ['cloud', 'token', 'revoke', 't', '--output', 'json']),
  ).toMatchObject({ exitCode: 0 });
  expect(
    fetcher.mock.calls.map(([url, init]) => [new URL(new Request(url).url).pathname, init?.method]),
  ).toEqual([
    ['/v1/projects/p/tokens', 'POST'],
    ['/v1/projects/p/tokens', 'GET'],
    ['/v1/projects/p/tokens', 'GET'],
    ['/v1/projects/p/tokens/t', 'DELETE'],
  ]);
  expect(fetcher.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ name: 'ci' }));
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
    'Bearer session',
  );
  expect(await readFile(join(home, 'cloud/credentials.json'), 'utf8')).toBe(credentials);
});
