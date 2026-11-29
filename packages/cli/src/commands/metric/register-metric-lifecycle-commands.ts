import type { Command } from 'commander';

import { setMutationHelp } from '../../help/command-help.js';
import {
  addMutationOptions,
  mutationRequestFields,
  type MutationCliOptions,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { registerMutationAction } from '../shared/command-request.js';
import { requiredInput } from '../shared/required-input.js';
import { runMetricMutation } from './run-metric-mutation.js';

type RemoveOptions = MutationCliOptions & { detach?: boolean };

/** Registers metric rename and removal commands that update references atomically. */
const registerMetricLifecycleCommands = (metric: Command, context: CommandContext): void => {
  const rename = addMutationOptions(
    metric.command('rename').description('Rename metric references atomically.'),
  )
    .argument('[metric-id]', 'current metric id')
    .argument('[new-id]', 'new metric id');

  registerMutationAction(rename, context, {
    command: 'metric.rename',
    build: function* ([metricId, newId], options, prompt) {
      return {
        ...mutationRequestFields('metric.rename', options),
        metric_id: yield* requiredInput(
          metricId,
          { path: '<metric-id>', question: 'Metric id: ' },
          prompt,
        ),
        new_id: yield* requiredInput(
          newId,
          { path: '<new-id>', question: 'New metric id: ' },
          prompt,
        ),
      };
    },
    execute: function* ({ request, options, prompt }) {
      yield* runMetricMutation({ request, options, prompt, context });
    },
  });

  setMutationHelp(rename, { examples: ['attest metric rename correct correctness'] });

  const remove = addMutationOptions(
    metric.command('remove').description('Remove one metric resource.'),
  )
    .argument('[metric-id]', 'metric id')
    .option('--detach', 'remove every test and case reference atomically');

  registerMutationAction(remove, context, {
    command: 'metric.remove',
    build: function* ([metricId], options: RemoveOptions, prompt) {
      const request = {
        ...mutationRequestFields('metric.remove', options),
        metric_id: yield* requiredInput(
          metricId,
          { path: '<metric-id>', question: 'Metric id: ' },
          prompt,
        ),
      };

      return options.detach === undefined ? request : { ...request, detach: options.detach };
    },
    execute: function* ({ request, options, prompt }) {
      yield* runMetricMutation({ request, options, prompt, context });
    },
  });

  setMutationHelp(remove, { examples: ['attest metric remove correct --dry-run'] });
};

export { registerMetricLifecycleCommands };
