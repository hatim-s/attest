import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NPM_REGISTRY, resolveDestination } from '../publish-destination.js';

let directory: string;

const servers: Server[] = [];

/** Starts a registry that answers any command, and records what it was asked. */
const startRegistry = async () => {
  const requests: string[] = [];

  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader('content-type', 'application/json').end('{"username":"tester"}');
  }).listen(0, '127.0.0.1');

  servers.push(server);
  await once(server, 'listening');
  // SAFETY: A server that listens on a TCP port reports its address as AddressInfo.
  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/`, requests };
};

const useSettings = (lines: string[]): Promise<void> =>
  writeFile(join(directory, 'npmrc'), lines.join('\n'));

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tasdiq-destination-'));
  vi.stubEnv('NPM_CONFIG_USERCONFIG', join(directory, 'npmrc'));
  await useSettings([]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  servers.splice(0).forEach((server) => server.close());
  await rm(directory, { force: true, recursive: true });
});

describe('where a release goes', () => {
  it('goes to npm when no setting says otherwise', async () => {
    expect(resolveDestination(directory, undefined)).toBe(NPM_REGISTRY);
    await useSettings(['registry=https://registry.npmjs.org', `@tasdiq:registry=${NPM_REGISTRY}`]);
    expect(resolveDestination(directory, NPM_REGISTRY)).toBe(NPM_REGISTRY);
  });

  it.each(['registry', '@tasdiq:registry'])(
    'refuses npm settings with another %s',
    async (name) => {
      await useSettings([`${name}=http://127.0.0.1:4873/`]);

      for (const requested of [undefined, NPM_REGISTRY])
        expect(() => resolveDestination(directory, requested)).toThrow(
          `npm is set to use http://127.0.0.1:4873/ for ${name}`,
        );
    },
  );

  it('rehearses only with a registry on this machine that the caller names', async () => {
    expect(resolveDestination(directory, 'http://127.0.0.1:4873')).toBe('http://127.0.0.1:4873/');

    for (const requested of ['https://npm.example.com/', 'http://127.0.0.1.example.com/', 'local'])
      expect(() => resolveDestination(directory, requested)).toThrow('A release goes to');
  });

  it('sends every npm command of a release to that one registry', async () => {
    const [general, scoped, intended] = [
      await startRegistry(),
      await startRegistry(),
      await startRegistry(),
    ];

    await useSettings([
      `registry=${general.url}`,
      `@tasdiq:registry=${scoped.url}`,
      ...[general, scoped, intended].map(({ url }) => `${url.slice(5)}:_authToken=token`),
    ]);
    await writeFile(join(directory, 'package.json'), '{"name":"@tasdiq/test","version":"1.0.0"}');

    // `runNpm` waits for npm, so it needs a process of its own while this one answers.
    const module = JSON.stringify(new URL('../publish-destination.ts', import.meta.url).pathname);
    const target = JSON.stringify({ directory, registry: intended.url });

    const release = spawn('bun', [
      '--eval',
      `import { runNpm } from ${module};
       for (const command of ['whoami', 'view @tasdiq/test', 'publish'])
         runNpm(${target}, command.split(' '));`,
    ]);

    await once(release, 'close');

    expect([general.requests, scoped.requests]).toEqual([[], []]);
    expect(intended.requests).toContain('GET /-/whoami');
    expect(intended.requests).toContain('PUT /@tasdiq%2ftest');
  }, 30_000);
});
