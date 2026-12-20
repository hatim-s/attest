import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Effect from 'effect/Effect';

import { AGENT_PROTOCOL, type AgentRequest } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { loadTransport } from '../adapter-loaders.js';
import { invokeAgent } from '../invoke.js';

const MARKER_PROBE_AGENT_PATH = fileURLToPath(
  new URL('./fixtures/marker-probe-agent.cjs', import.meta.url),
);

const request: AgentRequest = {
  protocol: AGENT_PROTOCOL,
  run_id: '01J9ZK7Q2M5X8W4V3T2R1QPN0M',
  case_id: 'invoke-test',
  input: {},
};

describe('invokeAgent', { timeout: 30_000 }, () => {
  it('maps a transport that cannot load to spawn_failed', async () => {
    const missing = new Error('missing module');

    const error = await Effect.runPromise(
      Effect.flip(loadTransport('HTTP', () => Promise.reject(missing))),
    );

    expect(error).toMatchObject({
      code: 'spawn_failed',
      message: 'Could not load the HTTP agent transport. Reinstall Attest.',
      cause: missing,
    });
  });

  it('does not redispatch a timed-out HTTP request whose completion is unknown', async () => {
    const pending: Array<() => void> = [];

    const httpFetch = (): Promise<Response> =>
      new Promise((resolve) => {
        pending.push(() => resolve(new Response(null, { status: 200 })));
      });

    try {
      const result = await Effect.runPromise(
        invokeAgent({ type: 'http', url: 'https://agent.invalid/' }, request, {
          timeoutMs: 20,
          outputCapBytes: 1_024,
          retries: 2,
          httpFetch,
        }),
      );

      expect(result).toMatchObject({
        status: 'invocation_error',
        error: { code: 'timeout', applicationStarted: true },
      });
      expect(pending).toHaveLength(1);
      expect(result.attempts).toHaveLength(1);
    } finally {
      for (const complete of pending) complete();
    }
  });

  it('gives every retry attempt a fresh working directory', async () => {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'attest-marker-probe-'));
    const statePath = join(stateDirectory, 'state');

    try {
      const result = await Effect.runPromise(
        invokeAgent(
          { type: 'cli', command: [process.execPath, MARKER_PROBE_AGENT_PATH] },
          request,
          {
            outputCapBytes: 1_024 * 1_024,
            retries: 1,
            terminationGraceMs: 100,
            timeoutMs: 8_000,
            env: { PATH: process.env.PATH ?? '', MARKER_PROBE_STATE_FILE: statePath },
          },
        ),
      );

      expect(result).toMatchObject({
        status: 'ok',
        report: { ok: true, value: { output: 'attempt isolated' } },
      });
      expect(result.attempts).toHaveLength(2);
    } finally {
      await rm(stateDirectory, { recursive: true, force: true });
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects %s retries before sending a request',
    async (retries) => {
      const controller = new AbortController();
      let requests = 0;

      // Cuts off a retry loop that never ends so the unfixed path fails instead of hanging.
      const httpFetch = (): Promise<Response> => {
        requests += 1;

        if (requests < 6) return Promise.resolve(new Response('', { status: 500 }));
        controller.abort();

        return Promise.reject(new DOMException('Retry loop cut off.', 'AbortError'));
      };

      await expect(
        Effect.runPromise(
          invokeAgent({ type: 'http', url: 'https://agent.invalid/' }, request, {
            outputCapBytes: 1_024,
            retries,
            timeoutMs: 1_000,
            httpFetch,
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow(/retries/u);
      expect(requests).toBe(0);
    },
  );
});
