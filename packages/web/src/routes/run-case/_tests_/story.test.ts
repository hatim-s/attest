import type { CaseRecord, StoredStoryTurn } from '@attest/core/records';
import { expect, it } from 'vitest';
import { caseExchange, turnExchange } from '../exchange.js';
import { askedCorrections, stoppingTurn, storyTurns, turnAnchor, turnAtHash } from '../story.js';

type OutputTurn = Extract<StoredStoryTurn, { ended_by: 'output' }>;

const turnFields = {
  verdict: 'pass',
  path: '.attest/stories/turn.json',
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

const asks = (metricName: string, ...ids: string[]): OutputTurn['metrics'][number] => ({
  metricName,
  kind: 'exec',
  status: 'evaluated',
  score: 1,
  pass: true,
  corrections: ids.map((id) => ({ id, instruction: `Fix ${id}` })),
});

const RUN_ID = '01MAVRE9QMMEY0X1APKDWVRJA3';

const record = (diagnostics: Partial<CaseRecord['diagnostics']>): CaseRecord => ({
  rowId: 'row',
  runId: RUN_ID,
  inputHash: 'hash',
  caseId: 'basic',
  suiteName: 'refunds',
  request: {
    protocol: 'attest.agent-invocation',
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
  response: { protocol: 'attest.agent/1', output: 'Hi' },
});

it('reads a record without saved turns or an expected value as one plain exchange', () => {
  const old = record({});

  expect(storyTurns(old)).toBeUndefined();
  expect(storyTurns(record({ storyTurns: [] }))).toBeUndefined();
  expect(caseExchange(old).expected).toBeUndefined();
});

it('gives each turn its own expected checks, and none to a turn without an output', () => {
  const { expectedMetrics } = record({});

  expect(turnExchange(turn(1), expectedMetrics).expectedMetrics).toEqual(['exact', 'tone']);

  const crashed: StoredStoryTurn = {
    ...turnFields,
    turn_id: 'crash',
    turn_index: 1,
    ended_by: 'agent_error',
    error: { message: 'Down' },
  };

  expect(turnExchange(crashed, expectedMetrics)).toMatchObject({
    output: { kind: 'error', message: 'Down' },
    expectedMetrics: [],
  });
});

it('says a story stopped only when its last turn had an error', () => {
  expect(stoppingTurn([turn(0), turn(1, { verdict: 'fail' })])).toBeUndefined();
  expect(stoppingTurn([turn(0), turn(1, { verdict: 'error' })])?.turn_id).toBe('t1');
});

it('follows corrections to the writer, the text or the JSON request of the next turn', () => {
  const asking = turn(0, { metrics: [asks('tone', 'eta')] });
  const generated = { writer: { model: 'openai/x' }, instructions: 'Ask.', duration_ms: 1 };
  const routeTo = (next?: StoredStoryTurn) => askedCorrections(asking, next)?.sent?.by;

  expect(routeTo(turn(1))).toBe('text');
  expect(routeTo(turn(1, { input: { form: 'refund' } }))).toBe('field');
  expect(routeTo(turn(1, { generated }))).toBe('writer');
  expect(routeTo()).toBeUndefined();
  expect(askedCorrections(turn(0), turn(1))).toBeUndefined();
});

it('sends only the first correction with an id, across every check of the turn', () => {
  const asking = turn(0, { metrics: [asks('one', 'eta'), asks('two', 'eta', 'tone')] });

  expect(askedCorrections(asking, turn(1))?.asked.map(({ repeated }) => repeated)).toEqual([
    false,
    true,
    false,
  ]);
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
