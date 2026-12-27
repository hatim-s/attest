import {
  METRIC_RESOURCE_SCHEMA_ID,
  PROJECT_SCHEMA_ID,
  TEST_RESOURCE_SCHEMA_ID,
  type ProjectResources,
} from '@tasdiq/contracts';
import { expect, it } from 'vitest';
import { ungradedTestWarnings } from '../ungraded-test-warnings.js';

it('lists the first ungraded case and one count per test', () => {
  const project: ProjectResources = {
    project: {
      schema: PROJECT_SCHEMA_ID,
      project_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      name: 'Review',
      resources: { agents: [], tests: [], metrics: [], datasets: [] },
    },
    agents: [],
    datasets: [],
    metrics: [
      {
        schema: METRIC_RESOURCE_SCHEMA_ID,
        id: 'present',
        name: 'Present',
        definition: { kind: 'assertion', assertions: [{ exists: { path: '$.output' } }] },
      },
    ],
    tests: [
      {
        schema: TEST_RESOURCE_SCHEMA_ID,
        id: 'smoke',
        name: 'Smoke',
        agent_id: 'agent',
        datasets: [],
        cases: [
          { id: 'first', input: '', metric_overrides: [{ metric_id: 'present', enabled: false }] },
          { id: 'second', input: '', metric_overrides: [{ metric_id: 'present', enabled: false }] },
          { id: 'third', input: '' },
        ],
        metrics: [{ metric_id: 'present' }],
      },
    ],
  };

  expect(ungradedTestWarnings(project)).toMatchObject([
    {
      code: 'cases_without_grading',
      message: '2 of 3 cases in test smoke have no grading metric, first: case first.',
    },
  ]);
});
