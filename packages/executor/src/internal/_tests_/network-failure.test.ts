import { createServer } from 'node:net';
import { once } from 'node:events';
import { expect, it } from 'vitest';

import { isString } from '@attest/contracts';
import { describeNetworkFailure } from '../network-failure.js';

/** Binds and frees a port, so nothing listens on it when the request arrives. */
const freePort = async (): Promise<number> => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');

  if (address === null || isString(address)) throw new Error('Expected a TCP address.');

  return address.port;
};

it('says that a server which is not running refused the connection', async () => {
  const host = `127.0.0.1:${await freePort()}`;
  const [outcome] = await Promise.allSettled([fetch(`http://${host}/`)]);

  if (outcome.status !== 'rejected') throw new Error('Expected the request to fail.');

  expect(describeNetworkFailure('HTTP transport failed', outcome.reason, host)).toMatch(
    `${host} refused the connection. Check that the server is running and the port is right.`,
  );
});

it('never repeats the text of a foreign error', () => {
  const cause = Object.assign(new Error('GET /?key=hunter2-secret failed'), { code: 'EWEIRD' });

  expect(describeNetworkFailure('HTTP transport failed', cause)).toBe(
    'HTTP transport failed (EWEIRD).',
  );
});

it('names the host when the failure has no code', async () => {
  // fetch refuses this port by itself, before any connection, and gives no error code.
  const [outcome] = await Promise.allSettled([fetch('http://127.0.0.1:9/')]);

  if (outcome.status !== 'rejected') throw new Error('Expected the request to fail.');

  expect(describeNetworkFailure('HTTP transport failed', outcome.reason, '127.0.0.1:9')).toBe(
    'HTTP transport failed. 127.0.0.1:9 gave no usable answer.',
  );
});
