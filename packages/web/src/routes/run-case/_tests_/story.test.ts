import type { CaseRecord, StoredStoryTurn } from '@tasdiq/core/records';
import { expect, it } from 'vitest';
import { caseExchange, turnExchange } from '../exchange.js';
import { storyTurns, turnAnchor, turnAtHash } from '../story.js';

type OutputTurn = Extract<StoredStoryTurn, { ended_by: 'output' }>;

const turnFields = {
  verdict: 'pass',
  path: '.tasdiq/stories/turn.json',
  input: 'Hello',
  artifacts: [],
  metrics: [],
  started_at: '2026-12-01T00:00:00.000Z',
  duration_ms: 5,
} as const;

const turn = (turn_index: number, fields: Partial<OutputTurn> = {}): StoredStoryTurn => ({
  ...turnFields,
  turn_id: `t${turn_index}`,
  turn_index,
  ended_by: 'output',
  output: 'Hi',
  ...fields,
});

const RUN_ID = '01MAVRE9QMMEY0X1APKDWVRJA3';

const record = (diagnostics: Partial<CaseRecord['diagnostics']>): CaseRecord => ({
  rowId: 'row',
  runId: RUN_ID,
  inputHash: 'hash',
  caseId: 'basic',
  suiteName: 'refunds',
  request: {
    protocol: 'tasdiq.agent-invocation',
    run_id: RUN_ID,
    case_id: 'basic',
    input: 'Hello',
  },
  startedAt: '2026-12-01T00:00:00.000Z',
  durationMs: 5,
  warnings: [],
  diagnostics,
  attempts: [],
  expectedMetrics: ['0:exact', '1:exact', '1:tone', '10:late'],
  metrics: [],
  outcome: 'completed',
  response: { protocol: 'tasdiq.agent/1', output: 'Hi' },
});

it('reads a record without saved turns or an expected value as one plain exchange', () => {
  const old = record({});

  expect(storyTurns(old)).toBeUndefined();
  expect(storyTurns(record({ storyTurns: [] }))).toBeUndefined();
  expect(caseExchange(old).expected).toBeUndefined();
});

it('keeps the expected value of a single case', () => {
  expect(caseExchange(record({ caseDefinition: { expected: '30 days' } })).expected).toBe(
    '30 days',
  );
});

it('gives each turn its own expected value and checks, and no checks without an output', () => {
  const { expectedMetrics } = record({});

  expect(turnExchange(turn(1, { expected: '30 days' }), expectedMetrics)).toMatchObject({
    expected: '30 days',
    expectedMetrics: ['exact', 'tone'],
  });

  const crashed: StoredStoryTurn = {
    ...turnFields,
    turn_id: 'crash',
    turn_index: 1,
    ended_by: 'agent_error',
    error: { message: 'Down' },
    expected: '30 days',
  };

  const exchange = turnExchange(crashed, expectedMetrics);

  expect(exchange).toMatchObject({ error: 'Down', expected: '30 days', expectedMetrics: [] });
  expect(exchange.output).toBeUndefined();
});

it('shows the output next to the error of a hook that failed after the agent answered', () => {
  const broken = {
    ...turnFields,
    turn_id: 'broken',
    turn_index: 1,
    ended_by: 'hook_error',
    error: { code: 'case_runner_failed', message: 'Hook exited with code 7.' },
  } as const;

  expect(turnExchange({ ...broken, output: 'Hi' }, [])).toMatchObject({
    error: 'case_runner_failed: Hook exited with code 7.',
    output: { kind: 'value', value: 'Hi' },
  });
  expect(turnExchange(broken, []).output).toBeUndefined();
});

it('finds the linked turn whether or not the router decoded the address', () => {
  const turns = ['first', '50% off / why?', 'a#b c&é'].map((turn_id, index) =>
    turn(index, { turn_id }),
  );

  for (const { turn_id } of turns) {
    expect(turnAtHash(turns, turnAnchor(turn_id))?.turn_id).toBe(turn_id);
    expect(turnAtHash(turns, `turn-${turn_id}`)?.turn_id).toBe(turn_id);
  }

  expect(turnAtHash(turns, 'turn-gone')).toBeUndefined();
  expect(turnAtHash(turns, '')).toBeUndefined();
});
