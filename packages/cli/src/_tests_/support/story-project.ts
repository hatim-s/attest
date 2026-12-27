import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import {
  AGENT_RESOURCE_SCHEMA_ID,
  CASE_SCHEMA_ID,
  DATASET_SCHEMA_ID,
  METRIC_RESOURCE_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  type ProjectResources,
  type TestCase,
} from '@attest/contracts';
import { applyProjectMutation, loadProject } from '@attest/local/project';
import { createEmptyProject } from './cli-test-support.js';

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
assert.deepEqual(Object.keys(story).sort(), ['corrections','history','turn_id','turn_index']);
assert.equal(story.history.length, turn);
if (structured) {
  assert.deepEqual(input, { edit: 'paint' });
  assert.deepEqual(story.corrections, [{id:'size',instruction:'Restore size'}]);
}
if (turn) {
  const prior = JSON.parse(readFileSync(import.meta.dirname + '/.attest/stories/' + run_id + '/refund/' + case_id + '/' + (turn-1) + '.json', 'utf8'));
  assert.equal(prior.metrics.length, 2);
  assert.deepEqual(story.history.at(-1), {turn_id:prior.turn_id,input:prior.input,output:prior.output});
}
if (turn === 1 && case_id === 'broken') process.exit(7);
const repaired = typeof input === 'string' && input.includes('Restore size');
const output = repaired || structured || case_id === 'passing' ? 'fixed' : story.history.at(-1)?.output ?? 'missing';
const artifacts = [{kind:'inline',path:'state.txt',encoding:'utf8',media_type:'text/plain',content:output}];
console.log(JSON.stringify({protocol, output, artifacts}));`;

const writer = `${readRequest}
const {protocol, case_id, input} = request;
assert.deepEqual(Object.keys(request).sort(), ['case_id','input','protocol','run_id']);
assert.deepEqual(Object.keys(input).sort(), ['corrections','history','instructions']);
assert.equal(input.instructions, 'Keep it');
assert.equal(input.history.length, 2);
assert.equal(input.history[0].turn_id, 'first');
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
assert.deepEqual(Object.keys(row.story).sort(), ['history','turn_id','turn_index']);
assert.equal(row.story.history.length, turn);
if (turn) {
  assert.equal(row.story.history[0].turn_id, 'first');
  assert.equal(row.story.history[0].output, row.id === 'passing' ? 'fixed' : 'missing');
}
assert.equal(readFileSync(artifact_dir + '/state.txt','utf8'),output);
if (row.id === 'outage' && process.argv[2] === 'first') process.exit(1);
const pass = !(row.id === 'writer-correction' && turn === 1) && (output === 'fixed' || (['split', 'outage'].includes(row.id) && process.argv[2] === 'second'));
const details = {prompt:row.input};
const corrections = pass ? [] : [{id:'size',instruction:'Restore size'}];
console.log(JSON.stringify({score:Number(pass),pass,details,corrections}));`;

const ids = ['first', 'second'];

/** Unwraps a fixture setup result before the CLI test runs. */
const fixtureValue = <A, E>(result: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(result)) throw Cause.squash(result.cause);

  return result.value;
};

/** Builds a native project with two independent command metrics and three turns per case. */
const createStoryProject = async (
  caseIds: string[],
  withWriter = true,
  execution?: NonNullable<ProjectResources['project']['defaults']>['eval'],
) => {
  const root = await createEmptyProject();
  await writeFile(join(root, 'agent.mjs'), agent);
  await writeFile(join(root, 'metric.mjs'), metric);
  await writeFile(join(root, 'writer.mjs'), writer);

  const cases = caseIds.map((id): TestCase => ({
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

  const { project, projectHash } = await Effect.runPromiseExit(loadProject({ project: root })).then(
    fixtureValue,
  );

  const candidate: ProjectResources = {
    project: { ...project, defaults: { ...project.defaults, eval: execution } },
    agents: [
      {
        schema: AGENT_RESOURCE_SCHEMA_ID,
        id: 'support',
        name: 'Support',
        transport: {
          kind: 'native_cli',
          lifecycle: 'per_case',
          argv: [process.execPath, './agent.mjs'],
        },
      },
      {
        schema: AGENT_RESOURCE_SCHEMA_ID,
        id: 'customer',
        name: 'Customer',
        transport: {
          kind: 'native_cli',
          lifecycle: 'per_case',
          argv: [process.execPath, './writer.mjs'],
        },
      },
    ],
    metrics: ids.map((id) => ({
      schema: METRIC_RESOURCE_SCHEMA_ID,
      id,
      name: id,
      definition: { kind: 'exec', argv: [process.execPath, './metric.mjs', id] },
    })),
    tests: [
      {
        schema: TEST_RESOURCE_SCHEMA_ID,
        id: 'refund',
        name: 'Refund',
        agent_id: 'support',
        turn_writer: withWriter ? { agent_id: 'customer' } : undefined,
        cases: [],
        datasets: [{ dataset_id: 'stories' }],
        metrics: ids.map((metric_id) => ({ metric_id })),
      },
    ],
    datasets: [
      {
        metadata: {
          schema: DATASET_SCHEMA_ID,
          case_schema: CASE_SCHEMA_ID,
          id: 'stories',
          name: 'Stories',
          case_count: cases.length,
        },
        cases,
      },
    ],
  };

  await Effect.runPromiseExit(
    applyProjectMutation({
      candidate,
      expectedProjectHash: projectHash,
      projectRoot: root,
    }),
  ).then(fixtureValue);

  return root;
};

export { createStoryProject, ids };
