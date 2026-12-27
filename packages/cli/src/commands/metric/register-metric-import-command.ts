import { Option, type Command } from 'commander';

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

type ImportOptions = MutationCliOptions & {
  as?: string;
  name?: string;
  replace?: boolean;
  type?: 'json';
};

/** Registers canonical JSON metric imports. */
const registerMetricImportCommand = (metric: Command, context: CommandContext): void => {
  const importCommand = addMutationOptions(
    metric.command('import').description('Import one canonical JSON metric from a file or stdin.'),
  )
    .argument('[source]', 'JSON file, or - for stdin: a metric resource or a metric.add request')
    .option('--replace', 'replace the definition, reset omitted fields, and keep test references')
    .option('--as <metric-id>', 'imported metric id')
    .addOption(new Option('--type <type>', 'import type').choices(['json']))
    .option('--name <name>', 'override the imported display name');

  registerMutationAction(importCommand, context, {
    command: 'metric.import',
    build: function* ([source], options: ImportOptions, prompt) {
      const request = {
        ...mutationRequestFields('metric.import', options),
        replace: options.replace,
        source: yield* requiredInput(
          source,
          { path: '<source>', question: 'Metric JSON path or -: ' },
          prompt,
        ),
        source_type: 'json' as const,
        metric_id: yield* requiredInput(
          options.as,
          { path: '--as', question: 'Imported metric id: ' },
          prompt,
        ),
      };

      return options.name === undefined ? request : { ...request, name: options.name };
    },
    execute: function* ({ request, options, prompt }) {
      yield* runMetricMutation({ request, options, prompt, context });
    },
  });

  setMutationHelp(importCommand, {
    examples: [
      'tasdiq metric import ./metric.json --type json --as correct',
      'tasdiq metric import - --type json --as correct',
      'tasdiq metric import --from-json ./metric-import.json --output json',
    ],
  });
};

export { registerMetricImportCommand };
