import { AGENT_PROTOCOL, TRACE_SCHEMA_ID, type AgentRequest } from '@attest/contracts';
import type { InvocationResult } from '@attest/executor';
import { describe, expect, it } from 'vitest';

import {
  redactAgentRequest,
  redactInvocation,
  redactMetricEvaluation,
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

  it('redacts payload text without corrupting protocol, warning, status, or trace fields', () => {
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
        stderrExcerpt: 'secret-value',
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
      stderrExcerpt: '[REDACTED]',
      httpStatus: 200,
      remoteJobId: 'ok',
      sandboxError: '[REDACTED]',
      lifecycleError: '[REDACTED]',
      sandboxCleanupConfirmed: false,
      sandboxCompletionConfirmed: false,
    });
    expect(redacted.rawExcerpt).toEqual({ text: '[REDACTED]', truncated: false });
    expect(redacted.warnings).toEqual([
      { code: 'unknown_field', path: 'secret-value', message: '[REDACTED]' },
    ]);

    if (redacted.status !== 'ok' || redacted.report?.ok !== true) throw new Error('unreachable');
    const response = redacted.report.value;
    expect(response.protocol).toBe(AGENT_PROTOCOL);

    if (!('output' in response)) throw new Error('unreachable');
    expect(response.output).toEqual({ status: '[REDACTED]', token: '[REDACTED]' });
    expect(response.trace?.schema).toBe(TRACE_SCHEMA_ID);
    expect(response.trace?.trace_id).toBe('trace-secret-value');
    expect(response.trace?.spans[0]).toMatchObject({
      span_id: 'span-secret-value',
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
