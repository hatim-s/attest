import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { execFileSync } from 'node:child_process';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseWithSchemaSync,
  portableProjectBundleSchema,
  stripStruct,
  type PortableProjectBundle,
} from '@tasdiq/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { valueFromExit } from '../../internal/effect-exit.js';
import { createCloudClient } from '../client.js';
import { readCloudLink, writeCloudLink } from '../link.js';
import { pullCloudProject, pushCloudProject } from '../sync.js';
import {
  createFolder,
  createMetricProject,
  failureOf,
  removeProjects,
  SCRIPT,
  writeFiles,
} from './support/metric-project.js';

const HELPER = 'tasdiq/metrics/code/lib/weigh.ts';

const DATA = 'tasdiq/metrics/code/lib/weights.json';

const PACKAGE_FILE = 'node_modules/counter/index.js';

const metricFiles = {
  [SCRIPT]:
    "import { count } from 'counter'; import { weigh } from './lib/weigh.ts'; console.log(weigh(count('a b')));",
  [HELPER]:
    "import weights from './weights.json'; export const weigh = (n: number) => n * weights.word;",
  [DATA]: '{ "word": 3 }',
  'node_modules/counter/package.json':
    '{ "name": "counter", "type": "module", "main": "index.js" }',
  [PACKAGE_FILE]: "export const count = (text) => text.split(' ').length;",
};

const run = async <A, E extends Error>(operation: Effect.Effect<A, E>): Promise<A> =>
  valueFromExit(await Effect.runPromiseExit(operation));

const uploadSchema = stripStruct({
  bundle: portableProjectBundleSchema,
  parent_revision_id: Schema.NullOr(Schema.String),
});

/** Stands in for the cloud: it keeps every pushed bundle and serves the newest one. */
const createCloud = async () => {
  const revisions: PortableProjectBundle[] = [];

  const reply = () => ({
    revision: {
      id: `revision-${revisions.length}`,
      project_id: 'project-1',
      created_at: '2026-10-01',
    },
  });

  const client = await run(
    createCloudClient({
      baseUrl: 'https://cloud.example',
      fetch: async (_url, init) => {
        if (init?.method !== 'POST')
          return Response.json({ ...reply(), bundle: revisions.at(-1)! });
        const body: unknown = await new Response(init.body).json();
        revisions.push(parseWithSchemaSync(uploadSchema, body).bundle);

        return Response.json(reply());
      },
    }),
  );

  const link = (root: string) =>
    run(
      writeCloudLink(root, {
        schema: 'tasdiq.cloud-link.v1',
        base_url: 'https://cloud.example',
        project_id: 'project-1',
        file_hashes: {},
      }),
    );

  return {
    revisions,
    link,
    push: (root: string, acknowledgeNoSecrets = false) =>
      run(pushCloudProject({ workingDirectory: root, client, acknowledgeNoSecrets })),
    pull: (root: string) => run(pullCloudProject({ workingDirectory: root, client })),
  };
};

const linkedProject = async (files: Record<string, string> = metricFiles) => {
  const cloud = await createCloud();
  const root = await createMetricProject(files);
  await cloud.link(root);

  return { cloud, root };
};

const confirmationError = { code: 'cli_usage', path: '--confirm-no-secrets' };

afterEach(removeProjects);

// Each push starts Bun, which takes longer when other suites run at the same time.
describe('pushing metrics that have a build', { timeout: 30_000 }, () => {
  it('uploads the build with the project files in it and reports both', async () => {
    const { cloud, root } = await linkedProject();
    const pushed = await cloud.push(root, true);
    const [bundle] = cloud.revisions;

    expect(Object.keys(bundle!.files)).toEqual([
      'tasdiq.project.json',
      HELPER,
      DATA,
      SCRIPT,
      'tasdiq/metrics/score.json',
    ]);
    expect(Object.keys(bundle!.metric_builds ?? {})).toEqual([SCRIPT]);
    expect(pushed.metric_builds).toMatchObject([
      { script: SCRIPT, files: [HELPER, DATA, SCRIPT], packages: ['counter'] },
    ]);
  });

  it('keeps the exact shape of a bundle whose metrics need no build', async () => {
    const { cloud, root } = await linkedProject({
      [SCRIPT]: "import { readFileSync } from 'node:fs';\nimport { file } from 'bun';",
    });

    const pushed = await cloud.push(root, true);

    expect(Object.keys(cloud.revisions[0]!)).toEqual(['schema', 'resources', 'files']);
    expect(pushed.metric_builds).toEqual([]);
    expect(await readFile(join(root, '.tasdiq/cloud.json'), 'utf8')).not.toContain('build_hashes');
  });

  it.each([
    ["import net from 'node:net';", 'It imports node:net, which the cloud runtime does not have.'],
    ["console.log(Bun.hash('a'));", 'It uses Bun.hash, which the cloud runtime does not have.'],
    [
      "import { createRequire } from 'node:module'; createRequire(import.meta.url)('./a.ts');",
      'It uses createRequire(), and Bun cannot follow what that loads. Use import instead.',
    ],
  ])('refuses the single-file metric %s', async (source, reason) => {
    const { cloud, root } = await linkedProject({ [SCRIPT]: source });

    await expect(cloud.push(root, true)).rejects.toThrow(reason);
  });

  it('reads no text as code in a single-file metric', async () => {
    const { cloud, root } = await linkedProject({
      [SCRIPT]: `import type { Socket } from 'node:net'; import { type Server } from 'node:http';
        const help = 'import net from "node:net"'; // Bun.hash(help)
        interface Rule { require: string[] } const rule: Rule = { require: [] }; console.log(rule.require);
        const { version, ...rest } = Bun; let options: Bun.Serve.Options; console.log(version, rest);
        console.log(help, Bun.version, \`Bun.serve({})\`);`,
    });

    await cloud.push(root, true);
    expect(cloud.revisions[0]).not.toHaveProperty('metric_builds');
  });

  it.each([
    ['a helper', HELPER, 'export const weigh = (n: number) => n;'],
    ['an imported data file', DATA, '{ "word": 4 }'],
    ['an installed package', PACKAGE_FILE, 'export const count = () => 7;'],
  ])('asks for confirmation again after %s changed', async (_name, path, contents) => {
    const { cloud, root } = await linkedProject();

    await expect(cloud.push(root)).rejects.toMatchObject({
      ...confirmationError,
      details: {
        changed_files: ['tasdiq.project.json', HELPER, DATA, SCRIPT, 'tasdiq/metrics/score.json'],
        metric_builds: [{ script: SCRIPT, files: [HELPER, DATA, SCRIPT], packages: ['counter'] }],
      },
    });
    await cloud.push(root, true);
    await cloud.push(root);
    await writeFiles(root, { [path]: contents });
    await expect(cloud.push(root)).rejects.toMatchObject(confirmationError);
    expect(cloud.revisions).toHaveLength(2);

    await cloud.push(root, true);
    expect(cloud.revisions[2]!.metric_builds).not.toEqual(cloud.revisions[1]!.metric_builds);
  });

  it('names a changed helper when the build stays the same', async () => {
    const { cloud, root } = await linkedProject();
    await cloud.push(root, true);
    await writeFiles(root, { [HELPER]: `${metricFiles[HELPER]} // only a comment` });

    await expect(cloud.push(root)).rejects.toMatchObject({
      ...confirmationError,
      details: { changed_files: [HELPER], removed_files: [], metric_builds: [] },
    });
  });

  it('bundles an import that follows a division after a non-null assertion', async () => {
    const { cloud, root } = await linkedProject({
      ...metricFiles,
      [SCRIPT]:
        'const half = (n?: number) => n! / 2 + `\\n%`;\nimport {\n  weigh,\n} from "./lib/weigh.ts";\nconsole.log(half(weigh(2)));',
    });

    await cloud.push(root, true);
    expect(Object.keys(cloud.revisions[0]!.files)).toContain(HELPER);
  });

  it('refuses folders that differ only in case', async () => {
    const { cloud, root } = await linkedProject({
      [SCRIPT]: "import './Lib/a.ts'; import './lib/b.ts';",
      'tasdiq/metrics/code/Lib/a.ts': 'console.log(1);',
      'tasdiq/metrics/code/lib/b.ts': 'console.log(2);',
      // Both names lead to one folder on macOS.
      'tasdiq/metrics/code/lib/a.ts': 'console.log(1);',
    });

    await expect(cloud.push(root, true)).rejects.toThrow('differ only in upper and lower case');
  });

  it('names the metric that imports a file over the size limit', async () => {
    const { cloud, root } = await linkedProject({
      ...metricFiles,
      [HELPER]:
        "import { word } from './weights.json'; export const weigh = (n: number) => n * word;",
      [DATA]: JSON.stringify({ word: 3, unused: 'x'.repeat(1_100_000) }),
    });

    await expect(cloud.push(root, true)).rejects.toThrow(
      `Metric script ${SCRIPT} imports ${DATA}, which is 1.05 MiB. An uploaded file can have 1 MiB.`,
    );
  });

  it('names the metric that takes the project over the file limit', async () => {
    const names = Array.from({ length: 100 }, (_, index) => `part${index}`);

    const { cloud, root } = await linkedProject({
      [SCRIPT]: names.map((name) => `import './${name}.ts';`).join('\n'),
      ...Object.fromEntries(
        names.map((name) => [`tasdiq/metrics/code/${name}.ts`, `console.log('${name}');`]),
      ),
    });

    const failure = await failureOf(cloud.push(root, true));

    expect(failure.message).toBe('The project uploads 103 files. A cloud revision can hold 100.');
    expect(JSON.stringify(failure.details)).toContain('bundles 101 project files');
  });
});

describe('pulling metrics that have a build', { timeout: 30_000 }, () => {
  it('restores a project that works and pushes as unchanged from another folder', async () => {
    const { cloud, root } = await linkedProject();
    await cloud.push(root, true);

    const other = await createFolder({
      'tasdiq.project.json': await readFile(join(root, 'tasdiq.project.json'), 'utf8'),
    });

    await cloud.link(other);
    await cloud.pull(other);
    await cp(join(root, 'node_modules'), join(other, 'node_modules'), { recursive: true });

    expect(execFileSync('bun', [SCRIPT], { cwd: other, encoding: 'utf8' })).toBe('6\n');
    expect(await run(readCloudLink(other))).toEqual(await run(readCloudLink(root)));

    await cloud.push(other);
    expect(cloud.revisions[1]).toEqual(cloud.revisions[0]);
  });

  it('forgets the builds of a revision that has none', async () => {
    const { cloud, root } = await linkedProject();
    await cloud.push(root, true);

    const { cloud: next, root: plain } = await linkedProject({ [SCRIPT]: 'console.log(1);' });
    await next.push(plain, true);
    cloud.revisions.push(next.revisions[0]!);
    await cloud.pull(root);

    expect(await run(readCloudLink(root))).not.toHaveProperty('build_hashes');
    await expect(readFile(join(root, HELPER))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
