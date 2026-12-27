import {
  AGENT_PROTOCOL,
  parseWithSchema,
  TRACE_SCHEMA_ID,
  traceSchema,
  type AgentRequest,
} from '@attest/contracts';
import type { InvocationResult } from '@attest/executor';
import { describe, expect, it } from 'vitest';

import {
  redactAgentRequest,
  redactAgentResponse,
  redactInvocation,
  redactMetricEvaluation,
  redactTrace,
} from '../evidence-redaction.js';

describe('redactAgentRequest', () => {
  it('preserves durable identities when a short environment secret occurs inside them', () => {
    const request: AgentRequest = {
      protocol: AGENT_PROTOCOL,
      run_id: '01M2BMD0VD0W58PDMNDVVJH9HX',
      case_id: 'plan-1',
      input: { round: 1, token: 'secret-value' },
      params: { api_key: 'unlisted-secret', model: 'safe' },
      story: {
        turn_id: 'turn-1',
        turn_index: 1,
        history: [{ turn_id: 'first', input: 'secret-value', output: { token: 'secret-value' } }],
        corrections: [{ id: 'size', instruction: 'secret-value' }],
      },
    };

    expect(redactAgentRequest(request, ['1', 'secret-value'])).toEqual({
      protocol: AGENT_PROTOCOL,
      run_id: '01M2BMD0VD0W58PDMNDVVJH9HX',
      case_id: 'plan-1',
      input: { round: 1, token: '[REDACTED]' },
      params: { api_key: '[REDACTED]', model: 'safe' },
      story: {
        turn_id: 'turn-1',
        turn_index: 1,
        history: [{ turn_id: 'first', input: '[REDACTED]', output: { token: '[REDACTED]' } }],
        corrections: [{ id: 'size', instruction: '[REDACTED]' }],
      },
    });
  });

  it('redacts payload text and agent-chosen names without corrupting protocol fields', () => {
    const timestamp = '2026-09-19T10:00:00.000Z';

    const warning = {
      code: 'unknown_field' as const,
      path: 'secret-value',
      message: 'secret-value',
    };

    const attempt: InvocationResult['attempts'][number] = {
      status: 'ok',
      raw: { protocol: AGENT_PROTOCOL, status: 'ok', payload: 'secret-value' },
      report: {
        ok: true,
        value: {
          protocol: AGENT_PROTOCOL,
          output: { status: 'ok', token: 'secret-value' },
          trace: {
            schema: TRACE_SCHEMA_ID,
            trace_id: 'trace-secret-value',
            spans: [
              {
                span_id: 'span-secret-value',
                parent_span_id: null,
                name: 'secret-value',
                kind: 'agent',
                start_time: timestamp,
                end_time: timestamp,
                status: { code: 'ok', message: 'secret-value' },
                attributes: { note: 'secret-value', token: 'unlisted-secret' },
                input: { token: 'secret-value' },
                output: { text: 'secret-value' },
              },
            ],
          },
        },
        warnings: [warning],
      },
      diagnostics: {
        stderrExcerpt: { text: 'secret-value', cut: undefined },
        httpStatus: 200,
        remoteJobId: 'ok',
        sandboxError: 'secret-value',
        lifecycleError: 'secret-value',
        sandboxCleanupConfirmed: false,
        sandboxCompletionConfirmed: false,
      },
      durationMs: 1,
      rawExcerpt: { text: 'secret-value', truncated: false },
      warnings: [warning],
    };

    const invocation: InvocationResult = { ...attempt, attempts: [attempt] };

    const redacted = redactInvocation(invocation, [
      'unknown_field',
      'ok',
      AGENT_PROTOCOL,
      TRACE_SCHEMA_ID,
      timestamp,
      'secret-value',
    ]);

    expect(redacted.status).toBe('ok');
    expect(redacted.diagnostics).toEqual({
      stderrExcerpt: { text: '[REDACTED]', cut: undefined },
      httpStatus: 200,
      remoteJobId: '[REDACTED]',
      sandboxError: '[REDACTED]',
      lifecycleError: '[REDACTED]',
      sandboxCleanupConfirmed: false,
      sandboxCompletionConfirmed: false,
    });
    expect(redacted.rawExcerpt).toEqual({ text: '[REDACTED]', truncated: false });
    expect(redacted.warnings).toEqual([
      { code: 'unknown_field', path: '[REDACTED]', message: '[REDACTED]' },
    ]);

    if (redacted.status !== 'ok' || redacted.report?.ok !== true) throw new Error('unreachable');
    const response = redacted.report.value;
    expect(response.protocol).toBe(AGENT_PROTOCOL);

    if (!('output' in response)) throw new Error('unreachable');
    expect(response.output).toEqual({ status: '[REDACTED]', token: '[REDACTED]' });
    expect(response.trace?.schema).toBe(TRACE_SCHEMA_ID);
    expect(response.trace?.trace_id).toBe('trace-[REDACTED]');
    expect(response.trace?.spans[0]).toMatchObject({
      span_id: 'span-[REDACTED]',
      start_time: timestamp,
      end_time: timestamp,
      name: '[REDACTED]',
      status: { code: 'ok', message: '[REDACTED]' },
      attributes: { note: '[REDACTED]', token: '[REDACTED]' },
      input: { token: '[REDACTED]' },
      output: { text: '[REDACTED]' },
    });
  });
});

describe('redactInvocation terminal reuse', () => {
  const secrets = ['secret-value'];

  const okAttempt = (payload: string): InvocationResult['attempts'][number] => {
    const value = { protocol: AGENT_PROTOCOL, output: { text: payload, password: 'unlisted' } };

    return {
      status: 'ok',
      raw: { ...value, extra: payload },
      report: { ok: true, value, warnings: [] },
      diagnostics: {},
      durationMs: 1,
      warnings: [],
    };
  };

  it('matches independent redaction when the terminal shares the last attempt payload', () => {
    const attempt = okAttempt('before secret-value after');
    const shared: InvocationResult = { ...attempt, attempts: [okAttempt('first'), attempt] };

    if (shared.status !== 'ok') throw new Error('unreachable');

    // The control gives the terminal its own copies of raw and report, so redactInvocation
    // cannot take the reuse branch and must walk them independently.
    const independent: InvocationResult = {
      ...shared,
      raw: structuredClone(shared.raw),
      report: structuredClone(shared.report),
    };

    if (independent.status !== 'ok' || attempt.status !== 'ok') throw new Error('unreachable');
    expect(independent.raw).not.toBe(attempt.raw);
    expect(independent.report).not.toBe(attempt.report);

    const reused = redactInvocation(shared, secrets);
    const lastAttempt = reused.attempts.at(-1);

    // Shared output objects prove the reuse branch ran on the shared invocation.
    if (reused.status !== 'ok' || lastAttempt?.status !== 'ok') throw new Error('unreachable');
    expect(reused.raw).toBe(lastAttempt.raw);
    expect(reused.report).toBe(lastAttempt.report);

    expect(reused).toEqual(redactInvocation(independent, secrets));
  });

  it('redacts the terminal payload itself when it differs from the last attempt', () => {
    const attempt = okAttempt('attempt secret-value');
    const terminal = okAttempt('terminal secret-value');
    const redacted = redactInvocation({ ...terminal, attempts: [attempt] }, secrets);

    if (redacted.status !== 'ok') throw new Error('unreachable');
    expect(redacted.raw).toEqual({
      protocol: AGENT_PROTOCOL,
      output: { text: 'terminal [REDACTED]', password: '[REDACTED]' },
      extra: 'terminal [REDACTED]',
    });
    expect(redacted.report).toEqual({
      ok: true,
      value: {
        protocol: AGENT_PROTOCOL,
        output: { text: 'terminal [REDACTED]', password: '[REDACTED]' },
      },
      warnings: [],
    });
  });
});

describe('redactMetricEvaluation', () => {
  it('redacts evidence without changing metric identity, kind, or status', () => {
    const evaluation = redactMetricEvaluation(
      {
        metricName: 'quality',
        kind: 'exec',
        status: 'evaluated',
        score: 1,
        pass: true,
        rationale: 'quality evaluated exec',
        details: { token: 'hidden', output: 'quality' },
      },
      ['quality', 'evaluated', 'exec'],
    );

    expect(evaluation).toMatchObject({
      metricName: 'quality',
      kind: 'exec',
      status: 'evaluated',
      score: 1,
      pass: true,
      rationale: '[REDACTED] [REDACTED] [REDACTED]',
      details: { token: '[REDACTED]', output: '[REDACTED]' },
    });
  });

  it('preserves error codes while redacting error messages and evidence', () => {
    const evaluation = redactMetricEvaluation(
      {
        metricName: 'quality',
        kind: 'exec',
        status: 'error',
        error: {
          kind: 'exec_spawn_failed',
          message: 'exec_spawn_failed with credential',
        },
        details: { diagnostic: 'credential' },
        judgeIo: { response: 'credential' },
      },
      ['error', 'exec_spawn_failed', 'credential'],
    );

    expect(evaluation).toMatchObject({
      status: 'error',
      error: {
        kind: 'exec_spawn_failed',
        message: '[REDACTED] with [REDACTED]',
      },
      details: { diagnostic: '[REDACTED]' },
      judgeIo: { response: '[REDACTED]' },
    });
  });
});

describe('names an agent chooses', () => {
  const first = 'sk-fake-aaaa1111';
  const second = 'sk-fake-bbbb2222';

  it('hides secrets used as object keys without losing an entry', () => {
    const redacted = redactMetricEvaluation(
      {
        metricName: 'usage',
        kind: 'exec',
        status: 'evaluated',
        pass: true,
        score: 1,
        durationMs: 1,
        details: { [first]: 1, [second]: 2, '[REDACTED]': 3, [`key_${first}`]: { [second]: 4 } },
      },
      [first, second],
    );

    expect(redacted.details).toEqual({
      '[REDACTED] (2)': 1,
      '[REDACTED] (3)': 2,
      '[REDACTED]': 3,
      'key_[REDACTED]': { '[REDACTED]': 4 },
    });
  });

  it('keeps a name that only contains a short secret and hides a name that equals it', () => {
    const response = redactAgentResponse(
      { protocol: AGENT_PROTOCOL, output: { token: 'ok', ok: true } },
      ['ok'],
    );

    expect(response).toMatchObject({ output: { token: '[REDACTED]', '[REDACTED]': true } });
  });

  it('hides secrets in an error code', () => {
    expect(
      redactAgentResponse(
        { protocol: AGENT_PROTOCOL, error: { code: first, message: `bad ${first}` } },
        [first],
      ),
    ).toEqual({
      protocol: AGENT_PROTOCOL,
      error: { code: '[REDACTED]', message: 'bad [REDACTED]' },
    });
  });

  it('hides secrets in trace attribute names and keeps span links valid', () => {
    const time = '2026-09-19T10:00:00.000Z';
    const span = { name: 's', kind: 'tool' as const, start_time: time, end_time: time };

    const redacted = redactTrace(
      {
        schema: TRACE_SCHEMA_ID,
        trace_id: 't',
        spans: [
          {
            ...span,
            span_id: first,
            parent_span_id: null,
            status: { code: 'ok' },
            attributes: { [first]: 1, [second]: 2 },
          },
          { ...span, span_id: second, parent_span_id: first, status: { code: 'ok' } },
        ],
      },
      [first, second],
    );

    expect(parseWithSchema(traceSchema, redacted).ok).toBe(true);
    expect(redacted.spans[0]?.attributes).toEqual({ '[REDACTED]': 1, '[REDACTED] (2)': 2 });
    expect(redacted.spans[1]?.parent_span_id).toBe(redacted.spans[0]?.span_id);
    expect(JSON.stringify(redacted)).not.toContain('fake');
  });
});

describe('numbers', () => {
  it('hides a number that spells a bound value of 8 or more characters', () => {
    const pin = 12345678;
    const time = '2026-09-19T10:00:00.000Z';

    const attempt: InvocationResult['attempts'][number] = {
      status: 'ok',
      raw: { pin, near: 123456789, short: 4711 },
      report: {
        ok: true,
        value: {
          protocol: AGENT_PROTOCOL,
          output: [pin],
          trace: {
            schema: TRACE_SCHEMA_ID,
            trace_id: 't',
            spans: [
              {
                span_id: 's',
                parent_span_id: null,
                name: 's',
                kind: 'tool',
                start_time: time,
                end_time: time,
                status: { code: 'ok' },
                attributes: { seen: pin, count: 4711 },
              },
            ],
          },
        },
        warnings: [],
      },
      diagnostics: { remoteJobId: pin },
      durationMs: pin,
      warnings: [],
    };

    const { attempts } = redactInvocation({ ...attempt, attempts: [attempt] }, [
      '12345678',
      '4711',
    ]);

    expect(attempts).toMatchObject([
      {
        raw: { pin: '[REDACTED]', near: 123456789, short: 4711 },
        report: {
          value: {
            output: ['[REDACTED]'],
            trace: { spans: [{ attributes: { seen: '[REDACTED]', count: 4711 } }] },
          },
        },
        diagnostics: { remoteJobId: '[REDACTED]' },
        durationMs: pin,
      },
    ]);
  });
});

describe('cut stdout excerpts', () => {
  it('drops the start of a secret that the excerpt cap split', () => {
    const attempt: InvocationResult['attempts'][number] = {
      status: 'ok',
      raw: null,
      diagnostics: {},
      durationMs: 1,
      rawExcerpt: { text: 'xxxx sk-fake-aa', truncated: true, sha256: 'a'.repeat(64) },
      warnings: [],
    };

    const redacted = redactInvocation({ ...attempt, attempts: [attempt] }, ['sk-fake-aaaa1111']);
    expect(redacted.rawExcerpt?.text).toBe('xxxx ');
  });
});
