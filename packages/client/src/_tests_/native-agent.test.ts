import { AGENT_PROTOCOL } from '@attest/contracts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import { serveAgent } from '../node.js';

const input = {
  protocol: AGENT_PROTOCOL,
  run_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  case_id: 'probe',
  input: 'hello',
};

it('flushes the CLI envelope and exits even when a noisy handler leaves a handle open', async () => {
  const moduleUrl = new URL('../../dist/node.js', import.meta.url).href;

  const entry = `
    import { runAgent } from ${JSON.stringify(moduleUrl)};
    await runAgent(async (input) => {
      console.log('noisy console');
      process.stdout.write('noisy write\\n');
      setInterval(() => {}, 60_000);
      return { output: input };
    });
  `;

  const result = promisify(execFile)(process.execPath, ['--input-type=module', '-e', entry], {
    timeout: 8_000,
  });

  result.child.stdin?.end(JSON.stringify(input));
  const { stdout, stderr } = await result;

  expect(stdout.trim()).toBe(JSON.stringify({ protocol: AGENT_PROTOCOL, output: 'hello' }));
  expect(stderr).toContain('noisy console');
  expect(stderr).toContain('noisy write');
}, 12_000);

it('answers later HTTP invocations after a rejected handler call', async () => {
  const server = await serveAgent({
    port: 0,
    handler: (value) =>
      value === 'bad'
        ? Promise.reject(new Error('agent error'))
        : Promise.resolve({ output: value }),
  });

  try {
    const invoke = async (value: string) => {
      const response = await fetch(server.url, {
        method: 'POST',
        body: JSON.stringify({ ...input, input: value }),
      });

      return response.text();
    };

    expect(await invoke('bad')).toContain('agent error');
    expect(await invoke('works')).toBe(
      JSON.stringify({ protocol: AGENT_PROTOCOL, output: 'works' }),
    );
  } finally {
    await server.close();
  }
});
