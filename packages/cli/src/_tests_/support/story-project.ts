import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { createEmptyProject, runJson } from './cli-test-support.js';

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
const structured = case_id === 'structured' && turn === 1;
assert.deepEqual(Object.keys(story).sort(), structured ? ['corrections','turn_id','turn_index','turns'] : ['turn_id','turn_index','turns']);
assert.equal(story.turns.length, turn);
if (structured) {
  assert.deepEqual(input, { edit: 'paint' });
  assert.deepEqual(story.corrections, [{id:'size',instruction:'Restore size'}]);
}
if (turn) {
  const prior = JSON.parse(readFileSync(import.meta.dirname + '/.attest/stories/' + run_id + '/refund/' + case_id + '/' + (turn-1) + '.json', 'utf8'));
  assert.equal(prior.metrics.length, 2);
  assert.deepEqual(story.turns.at(-1), {turn_id:prior.turn_id,input:prior.input,output:prior.output});
}
if (turn === 1 && case_id === 'broken') process.exit(7);
const repaired = typeof input === 'string' && input.includes('Restore size');
const output = repaired || structured || case_id === 'passing' ? 'fixed' : story.turns.at(-1)?.output ?? 'missing';
const artifacts = [{kind:'inline',path:'state.txt',encoding:'utf8',media_type:'text/plain',content:output}];
console.log(JSON.stringify({protocol, output, artifacts}));`;

const writer = `${readRequest}
const {protocol, case_id, input} = request;
assert.deepEqual(Object.keys(request).sort(), ['case_id','input','protocol','run_id']);
assert.deepEqual(Object.keys(input).sort(), ['corrections','instructions','turns']);
assert.equal(input.instructions, 'Keep it');
assert.equal(input.turns.length, 2);
assert.equal(input.turns[0].turn_id, 'first');
assert.equal(JSON.stringify(input).includes('private-'), false);
assert.deepEqual(input.corrections, case_id === 'writer-correction' ? [{id:'size',instruction:'Restore size'}] : []);
if (case_id === 'writer-broken') console.error('customer model is offline');
const result = case_id === 'writer-broken'
  ? { error: { message: 'Scripted writer outage' } }
  : { output: input.instructions + (input.corrections.length ? ' Restore size' : '') };
console.log(JSON.stringify({protocol, ...result}));`;

const metric = `${readRequest}
const {output, artifact_dir, case: row} = request;
const turn = row.story.turn_index;
assert.equal(row.expected, 'private-' + turn);
assert.deepEqual(Object.keys(row.story).sort(), ['turn_id','turn_index','turns']);
assert.equal(row.story.turns.length, turn);
if (turn) {
  assert.equal(row.story.turns[0].turn_id, 'first');
  assert.equal(row.story.turns[0].output, row.id === 'passing' ? 'fixed' : 'missing');
}
assert.equal(readFileSync(artifact_dir + '/state.txt','utf8'),output);
if (row.id === 'outage' && process.argv[2] === 'first') process.exit(1);
const pass = !(row.id === 'writer-correction' && turn === 1) && (output === 'fixed' || (['split', 'outage'].includes(row.id) && process.argv[2] === 'second'));
const details = {prompt:row.input,storyFeedback:pass ? [] : [{id:'size',instruction:'Restore size'}]};
console.log(JSON.stringify({score:Number(pass),pass,details}));`;

const ids = ['first', 'second'];

/** Builds a native project with two independent command metrics and three turns per case. */
const createStoryProject = async (caseIds: string[], withWriter = true) => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);
  await writeFile(join(root, 'metric.mjs'), metric);
  await writeFile(join(root, 'writer.mjs'), writer);

  const cases = caseIds.map((id) => ({
    id,
    input: id === 'repair' ? 'Create' : `Create ${id}`,
    expected: 'private-0',
    story: {
      turns: [
        {
          id: 'paint',
          input: id === 'structured' ? { edit: 'paint' } : 'Paint it',
          expected: 'private-1',
        },
        {
          id: 'keep',
          generate: 'Keep it',
          expected: 'private-2',
          metric_overrides:
            id === 'structured' ? [{ metric_id: 'second', enabled: false }] : undefined,
        },
      ],
    },
  }));

  await writeFile(join(root, 'stories.json'), JSON.stringify(cases));
  const argv = (...args: string[]) => JSON.stringify([process.execPath, ...args]);

  for (const args of [
    ['agent', 'add', 'support', '--argv-json', argv('./agent.mjs')],
    ['agent', 'add', 'customer', '--argv-json', argv('./writer.mjs')],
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
    [
      'test',
      'add',
      'refund',
      '--agent',
      'support',
      '--metric',
      'first',
      '--metric',
      'second',
      ...(withWriter ? ['--turn-writer-agent', 'customer'] : []),
    ],

    ['test', 'dataset', 'import', 'refund', './stories.json', '--as', 'stories'],
    ...(withWriter ? [['project', 'validate']] : []),
  ]) {
    const setup = await runJson(root, args);
    expect(setup.exitCode, JSON.stringify(setup.document)).toBe(0);
  }

  return root;
};

export { createStoryProject, ids };
