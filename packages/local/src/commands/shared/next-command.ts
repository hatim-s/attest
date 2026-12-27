import type { ChangedResource, ProjectResources } from '@attest/contracts';

import { agentTestCommand } from '../agent/authoring/case-input-mapping.js';

/** What a test needs before it can report something: cases first, then a run. */
const nextForTest = ({ tests, datasets }: ProjectResources, testId: string): string => {
  const test = tests.find(({ id }) => id === testId);

  // The test itself was removed.
  if (test === undefined) return 'attest list tests';

  const hasCases =
    test.cases.length > 0 ||
    test.datasets.some(({ dataset_id }) =>
      datasets.some(({ cases, metadata }) => metadata.id === dataset_id && cases.length > 0),
    );

  return hasCases ? `attest eval run ${testId}` : `attest test case import ${testId} <file>`;
};

/**
 * Names the command that moves the project closer to a passing eval after one change. `project` is
 * the state after the change, so a resource that is missing from it was removed.
 */
const nextCommand = (project: ProjectResources, resource: ChangedResource): string => {
  const { agents, datasets, metrics, tests } = project;

  switch (resource.type) {
    case 'project':
      return 'attest agent add --help';
    case 'agent': {
      const agent = agents.find(({ id }) => id === resource.id);

      return agent === undefined ? 'attest list agents' : agentTestCommand(agent);
    }

    case 'metric': {
      if (!metrics.some(({ id }) => id === resource.id)) return 'attest list metrics';

      const user = tests.find((test) =>
        test.metrics.some(({ metric_id }) => metric_id === resource.id),
      );

      if (user !== undefined) return nextForTest(project, user.id);
      const [test, otherTest] = tests;

      if (test !== undefined)
        return `attest test edit ${otherTest === undefined ? test.id : '<test-id>'} --add-metric ${resource.id}`;

      const agent = agents[0];

      return agent === undefined
        ? 'attest agent add --help'
        : `attest test add <test-id> --agent ${agent.id} --metric ${resource.id} --cases <file>`;
    }

    case 'dataset': {
      if (!datasets.some(({ metadata }) => metadata.id === resource.id))
        return 'attest list datasets';

      const user = tests.find((test) =>
        test.datasets.some(({ dataset_id }) => dataset_id === resource.id),
      );

      return user === undefined
        ? `attest test dataset attach <test-id> ${resource.id}`
        : nextForTest(project, user.id);
    }

    case 'test':
      return nextForTest(project, resource.id);
    case 'case':
      return nextForTest(project, resource.test_id);
  }
};

export { nextCommand };
