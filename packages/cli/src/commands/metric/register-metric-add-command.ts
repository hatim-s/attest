import {
  METRIC_PRESETS,
  httpRequestTemplateSchema,
  metricPresetIdSchema,
  spanKindSchema,
  spanStatusSchema,
} from '@tasdiq/contracts';
import { Option, type Command } from 'commander';

import { setMutationHelp } from '../../help/command-help.js';
import {
  HELP_OPTION,
  addMutationOptions,
  collect,
  mutationRequestFields,
  type MutationCliOptions,
} from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { localMetric } from '../shared/local-modules.js';
import { registerMutationAction } from '../shared/command-request.js';
import { requiredInput } from '../shared/required-input.js';
import { selectGuidedMetricFields } from './guided-metric-add.js';
import { promptPresetFields } from './guided-metric-prompts.js';
import type { GuidedMetricFields } from './guided-metric-prompts.js';
import { runMetricMutation } from './run-metric-mutation.js';

type MetricAddOptions = MutationCliOptions & GuidedMetricFields & { replace?: boolean };

/** Registers assertion, judge, executable, and HTTP metric authoring. */
const registerMetricAddCommand = (metric: Command, context: CommandContext): void => {
  const add = metric
    .command('add')
    .description('Add one assertion, judge, executable, or HTTP metric.')
    .argument('[metric-id]', 'metric id')
    .optionsGroup('What to check:')
    .addOption(
      new Option('--preset <preset>', 'kind of check, explained below').choices(
        metricPresetIdSchema.literals,
      ),
    )
    .option('--assert-json <json>', 'complete assertion check; repeatable', collect)
    .optionsGroup('Comparing the output:')
    .option('--path <path>', 'field to check, such as $.output.answer; alone, it must exist')
    .option('--value <json>', 'JSON value to compare with; exclusive with --value-from')
    .option(
      '--value-from <path>',
      'field to compare with; defaults to $.expected; exclusive with --value',
    )
    .option('--json-schema <json>', 'Draft 2020-12 JSON Schema')
    .option('--json-schema-file <path|->', 'read JSON Schema from a file or stdin')
    .option('--pattern <regex>', 'regular expression that must match')
    .option('--flags <flags>', 'regular-expression flags')
    .option('--lt <number>', 'less than')
    .option('--lte <number>', 'less than or equal')
    .option('--gt <number>', 'greater than')
    .option('--gte <number>', 'greater than or equal')
    .optionsGroup('Tool calls and trace spans:')
    .option('--tool <name>', 'tool name for tool-called, as the trace has it')
    .addOption(
      new Option('--tool-status <status>', 'tool status').choices(
        spanStatusSchema.schema.fields.code.literals,
      ),
    )
    .option('--count <integer>', 'number of matching calls or spans')
    .option(
      '--order <name>',
      'tool or span name, as the trace has it, in the expected order; repeatable',
      collect,
    )
    .option(
      '--arg-equals <path=json>',
      'tool argument that must equal a value; repeatable',
      collect,
    )
    .option(
      '--arg-contains <path=json>',
      'tool argument that must contain a value; repeatable',
      collect,
    )
    .option('--arg-exists <path>', 'tool argument that must exist; repeatable', collect)
    .addOption(new Option('--span-kind <kind>', 'trace span kind').choices(spanKindSchema.literals))
    .option('--span-name <name>', 'trace span name')
    .addOption(
      new Option('--span-status <status>', 'trace span status').choices(
        spanStatusSchema.schema.fields.code.literals,
      ),
    )
    .option('--attribute <name=json>', 'trace span attribute to match; repeatable', collect)
    .optionsGroup('Grading with a model:')
    .option(
      '--model <provider/model>',
      'anthropic/<model> or openai/<model>; reads ANTHROPIC_API_KEY or OPENAI_API_KEY at run time',
    )
    .option('--rubric <text>', 'when the judge should pass and fail an answer')
    .option('--rubric-file <path|->', 'read the rubric from a file or stdin')
    .option('--threshold <number>', 'lowest judge score that passes; defaults to 0.8')
    .optionsGroup('Grading with your own code:')
    .option(
      '--argv-json <json>',
      'command as a JSON array; reads { case, output, trace } as JSON on stdin and prints { score, pass }',
    )
    .option('--cwd <path>', 'project-relative folder to start the command in')
    .option('--env <name=variable>', 'pass an environment variable by reference', collect)
    .option('--env-literal <name=value>', 'pass a setting that is saved as plain text', collect)
    .option('--timeout <duration>', 'limit for the command or the HTTP call, such as 30s')
    .optionsGroup('Grading with an HTTP service:')
    .option('--url <url>', 'address that receives the same request')
    .addOption(
      new Option('--http-method <method>', 'HTTP method').choices(
        httpRequestTemplateSchema.fields.method.literals,
      ),
    )
    .option(
      '--header-env <header=source-env>',
      'read a header from an environment variable',
      collect,
    )
    .option(
      '--query-env <name=source-env>',
      'read a query value from an environment variable',
      collect,
    )
    .option('--body-json <json>', 'body to send instead')
    .option('--score-pointer <pointer>', 'field of the reply with the score; defaults to /score')
    .option('--pass-pointer <pointer>', 'field of the reply with the verdict; defaults to /pass')
    .option('--rationale-pointer <pointer>', 'field of the reply with the reason')
    .option('--details-pointer <pointer>', 'field of the reply with more details')
    .option('--corrections-pointer <pointer>', 'field of the reply with corrections for a story')
    .optionsGroup('Saving and output:')
    .option('--name <name>', 'metric display name; defaults to the id')
    .option('--replace', 'replace the definition, reset omitted fields, and keep test references');

  addMutationOptions(add).helpOption(...HELP_OPTION);

  registerMutationAction(add, context, {
    command: 'metric.add',
    build: function* ([metricId], options: MetricAddOptions, prompt) {
      const id = yield* requiredInput(
        metricId,
        { path: '<metric-id>', question: 'Metric id: ' },
        prompt,
      );

      const selected = yield* selectGuidedMetricFields(options, prompt, context);
      const guided = yield* promptPresetFields(selected, prompt);

      const { createMetricResource } = yield* localMetric;

      const resource = yield* createMetricResource({
        ...guided,
        metricId: id,
        readStdin: context.interaction.readStdin,
        workingDirectory: context.workingDirectory,
      });

      return {
        ...mutationRequestFields('metric.add', options),
        metric: resource,
        replace: options.replace,
      };
    },
    execute: function* ({ request, options, prompt }) {
      yield* runMetricMutation({ request, options, prompt, context });
    },
  });

  setMutationHelp(add, {
    examples: [
      'tasdiq metric add exact --preset output-equals',
      'tasdiq metric add safe --assert-json \'{"not":{"tool_calls":{"status":"error"}}}\'',
      'tasdiq metric add --from-json ./metric-add.json --output json',
    ],
    presets: METRIC_PRESETS,
  });
};

export { registerMetricAddCommand };
