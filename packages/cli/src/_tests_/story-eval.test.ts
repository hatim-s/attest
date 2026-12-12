import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { evalEventSchema, evalEventStreamSchema, parseWithSchemaSync } from '@attest/contracts';
import { createEmptyProject, runCommand, runJson } from './support/cli-test-support.js';

const readRequest = `
import {appendFileSync, readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const request = JSON.parse(readFileSync(0, 'utf8'));`;

// Each invocation starts in a fresh directory. Only the wire protocol carries state forward.
const agent = `${readRequest}
const {protocol, input, story, run_id, case_id} = request;
assert.deepEqual(Object.keys(request).sort(), ['case_id','input','protocol','run_id','story']);
const turn = story.turn_index;
appendFileSync(import.meta.dirname + '/' + case_id + '.log', story.turn_id + '\\n');
assert.deepEqual(Object.keys(story).sort(), turn ? ['previous_output','turn_id','turn_index'] : ['turn_id','turn_index']);
if (turn) {
  const prior = JSON.parse(readFileSync(import.meta.dirname + '/.attest/stories/' + run_id + '/refund/' + case_id + '/' + (turn-1) + '.json', 'utf8'));
  assert.equal(prior.metrics.length, 2);
  assert.equal(prior.execution.response.output, story.previous_output);
}
if (turn === 1 && case_id === 'broken') process.exit(7);
const output = input.includes('Restore size') ? 'fixed' : story.previous_output ?? 'missing';
const artifacts = [{kind:'inline',path:'state.txt',encoding:'utf8',media_type:'text/plain',content:output}];
console.log(JSON.stringify({protocol, output, artifacts}));`;

const metric = `${readRequest}
const {output, artifact_dir, case: row} = request;
assert.equal(row.expected, 'private-' + row.story.turn_index);
assert.equal(readFileSync(artifact_dir + '/state.txt','utf8'),output);
if (row.id === 'outage' && process.argv[2] === 'first') process.exit(1);
const pass = output === 'fixed' || (['split', 'outage'].includes(row.id) && process.argv[2] === 'second');
const details = {prompt:row.input,storyFeedback:pass ? [] : [{id:'size',instruction:'Restore size'}]};
console.log(JSON.stringify({score:Number(pass),pass,details}));`;

const ids = ['first', 'second'];

/** Validate the complete event stream before inspecting individual stories. */
const completedCases = (lines: string[]) =>
  parseWithSchemaSync(
    evalEventStreamSchema,
    lines.map((line) => parseWithSchemaSync(evalEventSchema, JSON.parse(line))),
  ).filter((event) => event.event === 'case_completed');

/** Builds a native project with two independent command metrics and three turns per case. */
const createStoryProject = async (caseIds: string[]) => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);
  await writeFile(join(root, 'metric.mjs'), metric);

  const edits = [
    { id: 'paint', input: 'Paint it', expected: 'private-1' },
    { id: 'keep', input: 'Keep it', expected: 'private-2' },
  ];

  const cases = caseIds.map((id) => ({
    id,
    input: id === 'repair' ? 'Create' : `Create ${id}`,
    expected: 'private-0',
    story: { edits },
  }));

  await writeFile(join(root, 'stories.json'), JSON.stringify(cases));
  const argv = (...args: string[]) => JSON.stringify([process.execPath, ...args]);

  for (const args of [
    ['agent', 'add', 'support', '--argv-json', argv('./agent.mjs')],
    ...ids.map((id) => [
      'metric',
      'add',
      id,
      '--preset',
      'command',
      '--argv-json',
      argv('./metric.mjs', id),
      '--yes',
    ]),
    ['test', 'add', 'refund', '--agent', 'support', '--metric', 'first', '--metric', 'second'],
    ['test', 'dataset', 'import', 'refund', './stories.json', '--as', 'stories'],
    ['project', 'validate'],
  ]) {
    const setup = await runJson(root, args);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  return root;
};

it('scores and stores each turn before editing, preserves a failed create and stops on transport error', async () => {
  const caseIds = ['repair', 'broken'];
  const root = await createStoryProject(caseIds);

  for (const id of caseIds) {
    const run = await runCommand(root, [
      'eval',
      'run',
      'refund',
      '--case',
      id,
      '--output',
      'jsonl',
    ]);

    const completed = completedCases(run.output)[0]!.data;
    const turns = completed.story_turns!;
    expect(run.exitCode).toBe(id === 'repair' ? 1 : 4);
    expect(completed.verdict).toBe(id === 'repair' ? 'fail' : 'error');
    expect(turns.map((turn) => turn.verdict)).toEqual(
      id === 'repair' ? ['fail', 'pass', 'pass'] : ['fail', 'error'],
    );
    const show = await runJson(root, ['show', 'run', completed.run_id]);
    expect(show.document).toMatchObject({
      result: { resource: { stories: [{ case_id: id, story_turns: turns }] } },
    });

    if (id === 'broken') continue;

    const prompts = [
      'Create',
      'Paint it\n\nCorrections from the previous turn:\n- Restore size',
      'Keep it',
    ];

    for (const { path, turn_index } of turns) {
      const prompt = prompts[turn_index];
      expect(JSON.parse(await readFile(join(root, path), 'utf8'))).toMatchObject({
        execution: {
          request: { case_id: id, run_id: completed.run_id, input: prompt },
          response: { artifacts: [{ content: turn_index ? 'fixed' : 'missing' }] },
        },
        metrics: ids.map((metricName) => ({ metricName, details: { prompt } })),
      });
    }
  }
}, 30_000);

it('grades only create for each selected story and saves its single turn', async () => {
  const root = await createStoryProject(['repair', 'split', 'outage']);

  const run = await runCommand(root, [
    'eval',
    'run',
    'refund',
    '--case',
    'repair',
    '--case',
    'split',
    '--create-only',
    '--output',
    'jsonl',
  ]);

  const completed = completedCases(run.output);

  expect(run.exitCode).toBe(1);
  expect(completed.map(({ data }) => data.case_id).sort()).toEqual(['repair', 'split']);

  for (const { data } of completed) {
    expect(await readFile(join(root, data.case_id + '.log'), 'utf8')).toBe('create\n');
    expect(data.story_turns).toMatchObject([{ turn_id: 'create', turn_index: 0, verdict: 'fail' }]);

    const receipt: unknown = JSON.parse(
      await readFile(join(root, data.story_turns![0]!.path), 'utf8'),
    );

    expect(receipt).toMatchObject({
      metrics: [
        { metricName: 'first', status: 'evaluated', pass: false },
        { metricName: 'second', status: 'evaluated', pass: data.case_id === 'split' },
      ],
    });
  }

  const show = await runJson(root, ['show', 'run', completed[0]!.data.run_id]);
  expect(show.document).toMatchObject({
    result: {
      resource: {
        labels: { create_only: 'true' },
        stories: completed.map(() => ({ story_turns: [{ turn_id: 'create' }] })),
      },
    },
  });
}, 30_000);

it('records a grader outage before stopping only that story and continues after split votes', async () => {
  const root = await createStoryProject(['outage', 'split']);
  const run = await runCommand(root, ['eval', 'run', 'refund', '--output', 'jsonl']);

  const completed = completedCases(run.output);
  const outage = completed.find((event) => event.data.case_id === 'outage')!.data;
  const split = completed.find((event) => event.data.case_id === 'split')!.data;

  expect(run.exitCode).toBe(4);
  expect(outage.verdict).toBe('error');
  expect(await readFile(join(root, 'outage.log'), 'utf8')).toBe('create\n');
  expect(outage.story_turns).toHaveLength(1);
  expect(
    JSON.parse(await readFile(join(root, outage.story_turns![0]!.path), 'utf8')),
  ).toMatchObject({
    verdict: 'error',
    metrics: [
      { metricName: 'first', status: 'error' },
      { metricName: 'second', status: 'evaluated', pass: true },
    ],
  });
  expect(split.story_turns?.map((turn) => turn.verdict)).toEqual(['fail', 'pass', 'pass']);
  expect(JSON.parse(await readFile(join(root, split.story_turns![0]!.path), 'utf8'))).toMatchObject(
    {
      metrics: [
        { status: 'evaluated', pass: false },
        { status: 'evaluated', pass: true },
      ],
    },
  );
}, 30_000);
