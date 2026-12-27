import { invokeHttpMetric } from '../internal/exec-http.js';
import { valueFromExit } from '@attest/executor/lifecycle';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { evaluateMetrics } from '../evaluate-metrics.js';
import { stripStruct } from '@attest/contracts';
import { parseWithSchemaSync, isString } from '@attest/contracts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import * as Schema from 'effect/Schema';

import type { CompletedMetricContext } from '../metric-evaluation.js';
import { executeExecutableMetric } from '../exec-metric.js';

/** Builds a completed execution context so every transport test shares exact request evidence. */
const metricContext = (): CompletedMetricContext => ({
  caseDefinition: {
    id: 'greeting',
    input: { locale: 'en' },
    expected: { greeting: 'hello' },
    params: { formal: false },
  },
  execution: { outcome: 'completed', output: 'hello', trace: null, artifacts: [] },
});

/** Resolves a fixture command through the active Node executable to avoid shell-specific behavior. */
const buildFixtureCommand = (fixtureName: string, ...commandArguments: string[]) => [
  process.execPath,
  fileURLToPath(new URL(`./fixtures/exec-metric/${fixtureName}`, import.meta.url)),
  ...commandArguments,
];

/** Uses the canonical hostile-agent behaviors wherever their transport shape already exercises the metric edge. */
const conformanceAgentCommand = (behavior: string) => [
  process.execPath,
  fileURLToPath(
    new URL(
      '../../../../../conformance/src/_tests_/fixtures/fake-agents/cli-agent.cjs',
      import.meta.url,
    ),
  ),
  `--behavior=${behavior}`,
];

/** Starts an in-process loopback endpoint and returns its base URL plus deterministic teardown. */
const startMetricServer = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ server: Server; url: string }> =>
  new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      if (address === null || isString(address)) {
        throw new Error('Expected a TCP listener address.');
      }

      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });

/** Streams up to 100 chunks and records whether the client hung up before the stream finished. */
const startChunkedServer = async (status: number, chunk: string) => {
  const progress = { chunksWritten: 0, responseClosed: false };

  const { server, url } = await startMetricServer((_request, response) => {
    response.writeHead(status);

    const interval = setInterval(() => {
      progress.chunksWritten += 1;
      response.write(chunk);

      if (progress.chunksWritten === 100) {
        clearInterval(interval);
        response.end();
      }
    }, 5);

    response.on('close', () => {
      progress.responseClosed = true;
      clearInterval(interval);
    });
  });

  return { server, url, progress };
};

/** Closes a fixture server so refusal tests exercise a real, previously valid loopback endpoint. */
const closeServer = async (server: Server): Promise<void> =>
  new Promise((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );

it.each([
  ['deadline', 'exec_timeout'],
  ['cancel', 'metric_cancelled'],
  ['reset', 'http_request_failed'],
] as const)('records a mid-body HTTP %s and continues metric evaluation', async (mode, code) => {
  const controller = new AbortController();
  let sentBody = false;

  const { server, url } = await startMetricServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"score":');
    sentBody = true;

    if (mode !== 'deadline') {
      const timer = setTimeout(() => {
        if (mode === 'cancel') controller.abort();
        else response.destroy();
      }, 50);

      response.once('close', () => clearTimeout(timer));
    }
  });

  try {
    const exit = await Effect.runPromiseExit(
      evaluateMetrics(
        [
          { name: 'http', type: 'exec', url },
          { name: 'after', type: 'assertion', assert: [{ exists: { path: '$.output' } }] },
        ],
        metricContext(),
        { signal: controller.signal, exec: { timeoutMs: mode === 'deadline' ? 300 : 2000 } },
      ),
    );

    expect(sentBody).toBe(true);

    if (Exit.isFailure(exit))
      throw new Error('Body failure escaped metric evidence.', { cause: exit.cause });
    expect(exit.value).toHaveLength(2);
    expect(exit.value[0]).toMatchObject({ status: 'error', error: { kind: code } });
    expect(exit.value[1]).toMatchObject({ metricName: 'after', status: 'evaluated' });
  } finally {
    const closed = closeServer(server);
    server.closeAllConnections();
    await closed;
  }
});

/** Checks a PID without mutating it; ESRCH means the direct child has been reaped. */
const isProcessAlive = (processIdentifier: number): boolean => {
  try {
    process.kill(processIdentifier, 0);

    return true;
  } catch {
    return false;
  }
};

describe('executeExecutableMetric command metrics', () => {
  it('validates isolated command transport output through the shared result contract', async () => {
    const commandTransport = vi.fn(() =>
      Effect.succeed({
        ok: true as const,
        text: JSON.stringify({ score: 0.8, pass: true }),
      }),
    );

    const definition = {
      name: 'isolated',
      type: 'exec' as const,
      command: ['python', 'metric.py'],
    };

    const evaluated = await Effect.runPromiseExit(
      executeExecutableMetric(definition, metricContext(), {
        commandTransport,
        outputCapBytes: 1234,
        timeoutMs: 5000,
      }),
    ).then(valueFromExit);

    expect(evaluated).toMatchObject({ status: 'evaluated', score: 0.8, pass: true });
    expect(commandTransport).toHaveBeenCalledWith(
      definition,
      expect.objectContaining({ output: 'hello', artifacts: [], artifact_dir: null }),
      expect.objectContaining({ outputCapBytes: 1234, timeoutMs: 5000 }),
    );
    commandTransport.mockReturnValue(Effect.succeed({ ok: true, text: '{"score":99}' }));

    const malformed = await Effect.runPromiseExit(
      executeExecutableMetric(definition, metricContext(), {
        commandTransport,
      }),
    ).then(valueFromExit);

    expect(malformed).toMatchObject({ status: 'error', error: { kind: 'exec_malformed_output' } });
  });

  it('writes artifacts into a temporary artifact_dir and removes it once the metric settles', async () => {
    const context = metricContext();

    context.execution.artifacts = [
      {
        kind: 'inline',
        path: 'notes/a.txt',
        media_type: 'text/plain',
        encoding: 'utf8',
        content: 'hello file',
      },
      {
        kind: 'inline',
        path: 'b.bin',
        media_type: 'application/octet-stream',
        encoding: 'base64',
        content: Buffer.from([0xff, 0x00, 0x01]).toString('base64'),
      },
    ];

    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'artifacts', type: 'exec', command: buildFixtureCommand('read-artifacts.mjs') },
        context,
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'evaluated', pass: true });

    const directory = parseWithSchemaSync(
      stripStruct({ details: stripStruct({ artifact_dir: Schema.String }) }),
      evaluation,
    ).details.artifact_dir;

    expect(directory).toContain('attest-metric-');
    await expect(access(directory)).rejects.toThrow();
  });

  it('normalizes a valid fixture result', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'fixture', type: 'exec', command: buildFixtureCommand('result.mjs') },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({
      metricName: 'fixture',
      kind: 'exec',
      status: 'evaluated',
      score: 1,
      pass: true,
    });
  });

  it('records non-zero exits with bounded stderr diagnostics', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'fixture', type: 'exec', command: conformanceAgentCommand('nonzero-exit') },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({
      status: 'error',
      error: { kind: 'exec_nonzero_exit' },
    });
  });

  it('records canonical malformed JSON output as malformed', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'fixture', type: 'exec', command: conformanceAgentCommand('malformed-json') },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation.status).toBe('error');

    if (evaluation.status === 'error') {
      expect(evaluation.error.kind).toBe('exec_malformed_output');
      expect(evaluation.error.message).toContain('Metric output was not valid JSON');
    }
  });

  it('uses the shared output cap option for command stdout', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'capped', type: 'exec', command: conformanceAgentCommand('huge-output') },
        metricContext(),
        { outputCapBytes: 512 },
      ),
    ).then(valueFromExit);

    expect(evaluation.status).toBe('error');

    if (evaluation.status === 'error') {
      expect(evaluation.error.kind).toBe('exec_malformed_output');
      expect(evaluation.error.message).toContain('512-byte');
    }
  });

  it('records contract issue paths for a JSON result with missing fields', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'fixture', type: 'exec', command: buildFixtureCommand('invalid-result.mjs') },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation.status).toBe('error');

    if (evaluation.status === 'error') {
      expect(evaluation.error.kind).toBe('exec_malformed_output');
      expect(evaluation.details).toMatchObject({ issues: [{ path: 'pass' }] });
    }
  });

  it('records a missing command without rejecting the evaluation', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'missing', type: 'exec', command: ['attest-missing-metric-command'] },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'exec_spawn_failed' } });
  });

  it('kills the process tree and reaps the direct child before resolving a timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-metric-'));
    const markerPath = join(directory, 'survival-marker');
    const processIdentifierPath = join(directory, 'process-id');

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric(
          {
            name: 'term-resistant',
            type: 'exec',
            command: buildFixtureCommand('term-resistant.mjs', processIdentifierPath, markerPath),
          },
          metricContext(),
          { timeoutMs: 1_000 },
        ),
      ).then(valueFromExit);

      const processIdentifier = Number(await readFile(processIdentifierPath, 'utf8'));

      expect(isProcessAlive(processIdentifier)).toBe(false);
      expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'exec_timeout' } });
      // Wait beyond the descendant's marker delay so a surviving grandchild cannot pass silently.
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await expect(access(markerPath)).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('reports caller cancellation distinctly without a synthetic score', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'attest-metric-'));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric(
          {
            name: 'cancelled',
            type: 'exec',
            command: buildFixtureCommand('sleep-with-child.mjs', join(directory, 'unused')),
          },
          metricContext(),
          { signal: controller.signal },
        ),
      ).then(valueFromExit);

      expect(evaluation).toMatchObject({
        status: 'error',
        error: { kind: 'metric_cancelled', message: 'Metric execution was cancelled.' },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('executeExecutableMetric HTTP metrics', () => {
  it('posts the request envelope and normalizes a 200 result', async () => {
    let requestBody = '';

    const { server, url } = await startMetricServer((request, response) => {
      request.on('data', (chunk: Buffer) => {
        requestBody += chunk.toString();
      });
      request.on('end', () => response.end(JSON.stringify({ score: 0.5, pass: true })));
    });

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric({ name: 'http', type: 'exec', url }, metricContext()),
      ).then(valueFromExit);

      expect(JSON.parse(requestBody)).toEqual({
        protocol: 'attest.metric-evaluation',
        case: {
          id: 'greeting',
          input: { locale: 'en' },
          expected: { greeting: 'hello' },
          params: { formal: false },
        },
        output: 'hello',
        trace: null,
        artifacts: [],
        artifact_dir: null,
      });
      expect(evaluation).toMatchObject({ status: 'evaluated', score: 0.5, pass: true });
    } finally {
      await closeServer(server);
    }
  });

  it('cancels an oversized streaming response at the shared output cap', async () => {
    const { server, url, progress } = await startChunkedServer(200, 'x'.repeat(256));

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric({ name: 'http-capped', type: 'exec', url }, metricContext(), {
          outputCapBytes: 512,
        }),
      ).then(valueFromExit);

      await vi.waitFor(() => expect(progress.responseClosed).toBe(true));

      expect(progress.chunksWritten).toBeLessThan(100);
      expect(evaluation).toMatchObject({
        status: 'error',
        error: { kind: 'exec_malformed_output' },
      });
      expect(evaluation.status === 'error' && evaluation.error.message).toContain('512-byte');
    } finally {
      await closeServer(server);
    }
  });

  it('cancels a non-200 response without reading its complete body', async () => {
    const { server, url, progress } = await startChunkedServer(503, 'unneeded diagnostics');

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric({ name: 'http-status', type: 'exec', url }, metricContext()),
      ).then(valueFromExit);

      await vi.waitFor(() => expect(progress.responseClosed).toBe(true));

      expect(progress.chunksWritten).toBeLessThan(100);
      expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'http_bad_status' } });
    } finally {
      await closeServer(server);
    }
  });

  it('maps a malformed 200 body to a protocol error', async () => {
    const { server, url } = await startMetricServer((_request, response) => {
      response.end('not JSON');
    });

    try {
      const evaluation = await Effect.runPromiseExit(
        executeExecutableMetric({ name: 'http', type: 'exec', url }, metricContext()),
      ).then(valueFromExit);

      expect(evaluation).toMatchObject({
        status: 'error',
        error: { kind: 'exec_malformed_output' },
      });
    } finally {
      await closeServer(server);
    }
  });

  it('rejects non-HTTP URL schemes before invoking fetch', async () => {
    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'unsafe-scheme', type: 'exec', url: 'ftp://metrics.example/result' },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(evaluation.status).toBe('error');

    if (evaluation.status === 'error') {
      expect(evaluation.error.kind).toBe('http_request_failed');
      expect(evaluation.error.message).toContain('must use http: or https:');
    }
  });

  it('maps a refusal after a loopback server is closed', async () => {
    const { server, url } = await startMetricServer((_request, response) => response.end());
    await closeServer(server);

    const evaluation = await Effect.runPromiseExit(
      executeExecutableMetric({ name: 'refused', type: 'exec', url }, metricContext()),
    ).then(valueFromExit);

    expect(evaluation).toMatchObject({ status: 'error', error: { kind: 'http_request_failed' } });
  });
});

it('keeps a non-200 status when its response body has already errored', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error('reset'));
    },
  });

  const stub = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 503 }));

  try {
    const result = await Effect.runPromiseExit(
      invokeHttpMetric({ name: 'http', type: 'exec', url: 'http://localhost' }, '{}', {
        timeoutMs: 1000,
        outputCapBytes: 1024,
      }),
    ).then(valueFromExit);

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'http_bad_status', details: { status: 503 } },
    });
    expect(body.locked).toBe(false);
  } finally {
    stub.mockRestore();
  }
});

it('retains a command metric failure when process observation is unavailable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-metric-no-ps-'));
  vi.stubEnv('PATH', directory);
  const warnings = vi.spyOn(process, 'emitWarning');

  try {
    const context = metricContext();
    context.execution.output = 'x'.repeat(2 * 1024 * 1024);

    const result = await Effect.runPromiseExit(
      executeExecutableMetric(
        {
          name: 'pipe',
          type: 'exec',
          command: [
            process.execPath,
            '-e',
            'process.stdin.destroy(); setTimeout(() => process.exit(7), 1500)',
          ],
        },
        context,
      ),
    ).then(valueFromExit);

    expect(result).toMatchObject({
      metricName: 'pipe',
      status: 'error',
      error: { kind: 'exec_spawn_failed' },
    });
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('ps on PATH'));
  } finally {
    warnings.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it('keeps a passing score when a helper survives without process observation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'attest-metric-score-'));
  const helperFile = join(directory, 'pid');
  vi.stubEnv('PATH', directory);
  const warnings = vi.spyOn(process, 'emitWarning');

  try {
    const program = `
      const helper = require('node:child_process').spawn(
        process.execPath, ['-e', 'setTimeout(() => {}, 9000)'], { stdio: 'ignore' },
      );
      helper.unref();
      require('node:fs').writeFileSync(${JSON.stringify(helperFile)}, String(helper.pid));
      process.stdin.resume();
      process.stdout.write(JSON.stringify({ score: 1, pass: true }));
    `;

    const result = await Effect.runPromiseExit(
      executeExecutableMetric(
        { name: 'score', type: 'exec', command: [process.execPath, '-e', program] },
        metricContext(),
      ),
    ).then(valueFromExit);

    expect(result).toMatchObject({
      metricName: 'score',
      status: 'evaluated',
      score: 1,
      pass: true,
    });
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining('ps on PATH'));
  } finally {
    warnings.mockRestore();
    vi.unstubAllEnvs();
    const pid = await readFile(helperFile, 'utf8').then(Number, () => undefined);

    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    }

    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it('observes a closed metric stdin pipe without an uncaught error', async () => {
  const context = metricContext();
  context.execution.output = 'x'.repeat(2 * 1024 * 1024);

  const result = await Effect.runPromiseExit(
    executeExecutableMetric(
      {
        name: 'pipe',
        type: 'exec',
        command: [
          process.execPath,
          '-e',
          'process.stdin.destroy(); setTimeout(() => process.exit(7), 25)',
        ],
      },
      context,
    ),
  ).then(valueFromExit);

  expect(result).toMatchObject({
    metricName: 'pipe',
    status: 'error',
    error: { kind: 'exec_spawn_failed' },
  });
});
