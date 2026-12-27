import { describe, expect, it } from 'vitest';

import { askedCorrections, correctionRoute, storyStop } from '../story-flow.js';

type Turn = Parameters<typeof storyStop>[0][number];

const turn = (turn_index: number, fields: Partial<Turn> = {}): Turn => ({
  turn_id: `t${turn_index}`,
  turn_index,
  verdict: 'pass',
  ended_by: 'output',
  metrics: [{ status: 'evaluated' }],
  ...fields,
});

describe('storyStop', () => {
  it('says nothing about a story that ran to its end, even when its last turn failed', () => {
    expect(storyStop([turn(0), turn(1, { verdict: 'fail' })], undefined)).toBeUndefined();
  });

  it.each<[string, Partial<Turn>]>([
    ['the agent failed', { ended_by: 'agent_error', error: { code: 'nonzero_exit' } }],
    ['the turn writer failed', { ended_by: 'writer_error', error: {} }],
    ['a hook failed', { ended_by: 'hook_error', error: { code: 'case_runner_failed' } }],
    ['the run ended first', { ended_by: 'agent_error', error: { code: 'cancelled' } }],
    ['a check could not run', { metrics: [{ status: 'evaluated' }, { status: 'error' }] }],
    ['a check could not run', { metrics: [] }],
  ])('says that %s', (why, fields) => {
    expect(storyStop([turn(0), turn(1, { verdict: 'error', ...fields })], undefined)).toBe(
      `The story stopped at turn 1 "t1", because ${why}. Any turns planned after it did not run.`,
    );
  });

  it('gives the reason of the case when the run was interrupted between two turns', () => {
    const interrupted = 'The run was interrupted before the story finished.';

    expect(storyStop([turn(0)], interrupted)).toBe(
      `The story stopped after turn 0 "t0". ${interrupted}`,
    );
  });
});

it('sends only the first correction with an id, across every check of the turn', () => {
  const asks = (metricName: string, ...ids: string[]) => ({
    metricName,
    corrections: ids.map((id) => ({ id, instruction: `Fix ${id}` })),
  });

  expect(
    askedCorrections([asks('one', 'eta'), asks('two', 'eta', 'tone')]).map(
      ({ id, metricName, repeated }) => [id, metricName, repeated],
    ),
  ).toEqual([
    ['eta', 'one', false],
    ['eta', 'two', true],
    ['tone', 'two', false],
  ]);
});

it('follows corrections to the writer, the text or the JSON request of the next turn', () => {
  const next = { turn_id: 'ask', turn_index: 1, written: false };

  expect(correctionRoute({ ...next, input: 'Go on' })).toBe(
    'Added to the input text of turn 1 "ask".',
  );
  expect(correctionRoute({ ...next, input: { form: 'refund' } })).toContain('story.corrections');
  expect(correctionRoute({ ...next, input: 'Go on', written: true })).toBe(
    'Sent to the writer of turn 1 "ask".',
  );
  expect(correctionRoute(next)).toContain('saved no input');
  expect(correctionRoute(undefined)).toBe('Not sent, because no later turn ran.');
});
