import { AGENT_PROTOCOL, type RawExcerpt } from '@attest/contracts';
import { describe, expect, it } from 'vitest';

import { caseRecordVerdict } from '../../case-summary.js';
import { caseRecordSchema, storedCaseExecutionSchema } from '../record-schema.js';
import { parseRecord } from '../record-validation.js';

import { readStoryTurnReceipts, rememberAlphaStoryReceipts } from '../recorded-alpha-runs.js';

const executionWithExcerpt = (rawExcerpt: RawExcerpt) => ({
  caseId: 'capital',
  suiteName: 'smoke',
  outcome: 'completed',
  request: {
    protocol: AGENT_PROTOCOL,
    run_id: '01JA0000000000000000000000',
    case_id: 'capital',
    input: 'Paris?',
  },
  response: { protocol: AGENT_PROTOCOL, output: 'Paris' },
  startedAt: '2026-10-17T00:00:00.000Z',
  durationMs: 1,
  warnings: [],
  diagnostics: {},
  attempts: [{ status: 'ok', diagnostics: {}, durationMs: 1, warnings: [], rawExcerpt }],
  expectedMetrics: [],
});

describe('stored attempt excerpts', () => {
  it('rejects a truncated excerpt that cannot identify the full payload', () => {
    const parsed = parseRecord(
      storedCaseExecutionSchema,
      executionWithExcerpt({ text: 'Par', truncated: true }),
      'execution',
    );

    expect(parsed.ok).toBe(false);

    if (parsed.ok) throw new Error('Expected invalid excerpt to be rejected.');
    expect(parsed.violations).toContain(
      'execution.attempts[0].rawExcerpt a truncated excerpt must carry the sha256 of the full payload',
    );
    expect(
      parseRecord(
        storedCaseExecutionSchema,
        executionWithExcerpt({ text: 'Par', truncated: true, sha256: 'a'.repeat(64) }),
        'execution',
      ).ok,
    ).toBe(true);
  });

  it('reads a stored case written before cap-overflow excerpts carried a sha256', () => {
    const historical = executionWithExcerpt({ text: 'Par', truncated: true });
    const stored = { ...historical, rowId: 'row', runId: 'run', inputHash: 'hash', metrics: [] };

    expect(parseRecord(caseRecordSchema, stored, 'case').ok).toBe(true);
    expect(parseRecord(storedCaseExecutionSchema, historical, 'execution').ok).toBe(false);
    expect(
      parseRecord(
        caseRecordSchema,
        {
          ...stored,
          attempts: [
            { ...stored.attempts[0], rawExcerpt: { text: 'Par', truncated: true, sha256: 'A' } },
          ],
        },
        'case',
      ).ok,
    ).toBe(false);
  });
});

it('keeps a historical stored error verdict for an agent error envelope', () => {
  const parsed = parseRecord(
    caseRecordSchema,
    {
      ...executionWithExcerpt({ text: '', truncated: false }),
      response: { protocol: AGENT_PROTOCOL, error: { message: 'Agent declined.' } },
      rowId: 'row',
      runId: 'run',
      inputHash: 'hash',
      metrics: [],
      verdict: 'error',
    },
    'case',
  );

  if (!parsed.ok) throw new Error('Expected a stored case.');
  expect(caseRecordVerdict(parsed.value)).toBe('error');
  expect(caseRecordVerdict({ ...parsed.value, verdict: undefined })).toBe('fail');
});

describe('stored response artifacts', () => {
  const artifact = {
    kind: 'inline',
    path: 'answer.ts',
    media_type: 'text/typescript',
    encoding: 'utf8',
    content: 'export const answer = 42;',
  };

  const parseWithArtifacts = (artifacts: unknown[]) =>
    parseRecord(
      caseRecordSchema,
      {
        ...executionWithExcerpt({ text: 'Paris', truncated: false }),
        response: { protocol: AGENT_PROTOCOL, output: 'Paris', artifacts },
        rowId: 'row',
        runId: 'run',
        inputHash: 'hash',
        metrics: [],
      },
      'case',
    );

  it('keeps inline artifacts and rejects references and unsafe paths', () => {
    expect(parseWithArtifacts([artifact])).toMatchObject({
      ok: true,
      value: { response: { artifacts: [artifact] } },
    });
    expect(parseWithArtifacts([{ kind: 'reference', path: 'answer.ts', id: 'blob-1' }]).ok).toBe(
      false,
    );
    expect(parseWithArtifacts([{ ...artifact, path: '../answer.ts' }]).ok).toBe(false);
  });
});

it('reads a legacy story receipt and request without admitting that request on writes', () => {
  const base = executionWithExcerpt({ text: 'Paris', truncated: false });

  const receipt = {
    turn_id: 'create',
    turn_index: 0,
    verdict: 'pass',
    path: '.attest/stories/0.json',
  };

  const historical = {
    ...base,
    request: {
      ...base.request,
      story: { turn_id: 'keep', turn_index: 1, previous_output: null },
    },
    diagnostics: { storyTurns: [receipt] },
  };

  const parsed = parseRecord(
    caseRecordSchema,
    { ...historical, rowId: 'row', runId: 'run', inputHash: 'hash', metrics: [] },
    'case',
  );

  expect(parsed).toMatchObject({
    ok: true,
    value: {
      request: { story: { turn_id: 'keep', turn_index: 1, history: [], corrections: [] } },
      diagnostics: {},
    },
  });

  if (!parsed.ok) throw new Error(parsed.violations.join(', '));
  rememberAlphaStoryReceipts(parsed.value, historical.diagnostics);
  expect(readStoryTurnReceipts(parsed.value)).toEqual([receipt]);
  expect(parsed.value.diagnostics).not.toHaveProperty('alphaStoryReceipts');
  expect(parseRecord(storedCaseExecutionSchema, historical, 'execution').ok).toBe(false);
});

it('converts alpha writer failure evidence and its receipt into one recorded turn', () => {
  const base = executionWithExcerpt({ text: 'Paris', truncated: false });
  const identity = { turn_id: 'retry', turn_index: 1, verdict: 'error' };
  const error = { code: 'invalid_envelope', message: 'Writer returned no prompt.' };
  const writer = { agent_id: 'customer' };
  const path = '.attest/stories/1.json';

  const historical = {
    ...base,
    rowId: 'row',
    runId: 'run',
    inputHash: 'hash',
    metrics: [],
    request: { ...base.request, story: { turn_id: 'retry', turn_index: 1, turns: [] } },
    diagnostics: {
      storyTurns: [{ ...identity, path }],
      storyEvidence: [
        {
          ...identity,
          artifacts: [],
          metrics: [],
          startedAt: base.startedAt,
          durationMs: 1,
          error,
          generated: { writer, instructions: 'Try again', durationMs: 1, status: 'failed' },
        },
      ],
    },
  };

  expect(parseRecord(caseRecordSchema, historical, 'case')).toMatchObject({
    ok: true,
    value: {
      diagnostics: {
        storyTurns: [{ ...identity, path, ended_by: 'writer_error', error, generated: { writer } }],
      },
    },
  });
});

it('prefers full current turns over obsolete evidence in the same record', () => {
  const base = executionWithExcerpt({ text: 'Paris', truncated: false });

  const turn = {
    turn_id: 'first',
    turn_index: 0,
    verdict: 'pass',
    path: 'turn.json',
    ended_by: 'output',
    output: 'Paris',
    started_at: base.startedAt,
    duration_ms: 1,
    artifacts: [],
    metrics: [],
  };

  expect(
    parseRecord(
      caseRecordSchema,
      {
        ...base,
        rowId: 'row',
        runId: 'run',
        inputHash: 'hash',
        metrics: [],
        diagnostics: { storyTurns: [turn], storyEvidence: [{ output: 'London' }] },
      },
      'case',
    ),
  ).toMatchObject({ ok: true, value: { diagnostics: { storyTurns: [turn] } } });
});
