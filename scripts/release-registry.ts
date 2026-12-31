import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { isString, parseManifest } from './release-json.js';
import { distTagFor } from './release-packages.js';

/** Serves the current release archives on loopback and reads other packages from npm. */
const startReleaseRegistry = async (releaseDirectory: string) => {
  const archives = new Map<string, { metadata: string; contents: Buffer }>();

  const server = createServer(async (request, response) => {
    try {
      const upstream = new URL('https://registry.npmjs.org');
      const url = new URL(request.url ?? '/', upstream);
      const name = decodeURIComponent(url.pathname.slice(1));
      const tarballPrefix = '-/tasdiq/';
      const tarball = name.startsWith(tarballPrefix);
      const archive = archives.get(tarball ? name.slice(tarballPrefix.length) : name);

      if (request.method !== 'GET' || url.origin !== upstream.origin) {
        response.writeHead(404).end();
      } else if (archive) {
        response
          .writeHead(200, {
            'content-type': tarball ? 'application/octet-stream' : 'application/json',
          })
          .end(tarball ? archive.contents : archive.metadata);
      } else if (name.startsWith('@tasdiq/') || tarball) {
        response.writeHead(404).end();
      } else {
        const result = await fetch(url, {
          headers: { accept: request.headers.accept ?? '*/*' },
          signal: AbortSignal.timeout(30_000),
        });

        const body = Buffer.from(await result.arrayBuffer());
        response
          .writeHead(result.status, {
            'content-type': result.headers.get('content-type') ?? 'application/octet-stream',
          })
          .end(body);
      }
    } catch (error) {
      response.writeHead(502).end(String(error));
    }
  });

  const files = (await readdir(releaseDirectory)).filter((file) => file.endsWith('.tgz'));
  assert.equal(files.length, 10, 'Expected all ten release packages.');

  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;

  const close = async (): Promise<void> => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  };

  try {
    const address = server.address();
    assert(address && !isString(address));
    const url = `http://127.0.0.1:${address.port}/`;
    const published = new Date().toISOString();

    for (const file of files) {
      const path = join(releaseDirectory, file);

      const manifest = parseManifest(
        execFileSync('tar', ['-xOzf', path, 'package/package.json'], { encoding: 'utf8' }),
      );

      const { name, version } = manifest;
      const contents = await readFile(path);

      const dist = {
        tarball: `${url}-/tasdiq/${encodeURIComponent(name)}`,
        integrity: `sha512-${createHash('sha512').update(contents).digest('base64')}`,
      };

      const metadata = JSON.stringify({
        name,
        'dist-tags': { [distTagFor(version)]: version },
        time: { created: published, modified: published, [version]: published },
        versions: { [version]: { ...manifest, dist } },
      });

      archives.set(name, { metadata, contents });
    }

    return { url, close };
  } catch (error) {
    await close();
    throw error;
  }
};

export { startReleaseRegistry };
