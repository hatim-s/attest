import type { CallerPath } from '@tasdiq/local';
import * as Effect from 'effect/Effect';
import type { MetricAddFields } from '@tasdiq/local/metric';

import { TasdiqCliError } from '../../errors/cli-error.js';
import { ask, requiredInput, type PromptContext } from '../shared/required-input.js';

type GuidedMetricFields = Omit<MetricAddFields, 'metricId' | 'readStdin' | 'workingDirectory'>;

const preview = (evidence: string, operator: string): string =>
  `Assertion preview: evidence=${evidence}; operator=${operator}.\n`;

/** Collects a regex or numeric threshold immediately after the operator is chosen. */
const promptValueOperator = <Options extends GuidedMetricFields>(
  options: Options,
  operator: string,
  prompt: PromptContext,
) =>
  Effect.gen(function* () {
    const evidence = options.path ?? '';

    switch (operator) {
      case 'regex': {
        const pattern = yield* requiredInput(
          undefined,
          { path: '--pattern', question: `${preview(evidence, operator)}Regular expression: ` },
          prompt,
        );

        return { ...options, pattern };
      }

      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte': {
        const threshold = yield* requiredInput(
          undefined,
          { path: `--${operator}`, question: `${preview(evidence, operator)}Numeric threshold: ` },
          prompt,
        );

        return { ...options, [operator]: threshold };
      }

      default:
        return options;
    }
  });

/** Asks for the selected preset's missing fields in terminal order. */
const promptPresetFields = <Options extends GuidedMetricFields>(
  options: Options,
  prompt: PromptContext,
) =>
  Effect.gen(function* () {
    if (!prompt.interactive) return options;

    const evidence = options.path ?? '$.output';

    const require = (path: CallerPath, question: string) =>
      requiredInput(undefined, { path, question }, prompt);

    switch (options.preset) {
      case 'output-equals':
      case 'output-contains': {
        if (options.value !== undefined || options.valueFrom !== undefined) return options;
        const operator = options.preset === 'output-equals' ? 'equals' : 'contains';

        const choice =
          (yield* ask(
            prompt,
            `${preview(evidence, operator)}Compare with [expected] (expected|literal|path): `,
          )).trim() || 'expected';

        if (choice === 'expected') return options;

        if (choice === 'literal')
          return { ...options, value: yield* require('--value', 'JSON value: ') };

        if (choice === 'path')
          return { ...options, valueFrom: yield* require('--value-from', 'Comparison path: ') };

        return yield* new TasdiqCliError('cli_usage', 'Choose expected, literal, or path.', {
          path: '--value-from',
        });
      }

      case 'output-schema':
        if (options.jsonSchema !== undefined || options.jsonSchemaFile !== undefined)
          return options;

        return {
          ...options,
          jsonSchema:
            yield* require('--json-schema', `${preview(evidence, 'json-schema')}JSON Schema: `),
        };
      case 'judge-rubric': {
        const guided = { ...options };

        if (!options.model?.trim()) guided.model = yield* require('--model', 'Provider/model: ');

        if (options.rubric === undefined && options.rubricFile === undefined) {
          guided.rubric = yield* require('--rubric', 'Rubric: ');
        }

        return guided;
      }

      case 'command':
        if (options.argvJson?.trim()) return options;

        return { ...options, argvJson: yield* require('--argv-json', 'Metric argv JSON: ') };
      case 'http':
        if (options.url?.trim()) return options;

        return { ...options, url: yield* require('--url', 'Metric URL: ') };
      case 'tool-called':
        if (options.tool?.trim()) return options;

        return {
          ...options,
          tool: yield* require('--tool', `${preview('trace', 'tool-called')}Tool name: `),
        };
      case 'tool-order': {
        if ((options.order?.length ?? 0) > 0) return options;

        const order =
          yield* require('--order', `${preview('trace', 'tool-order')}Tool names in order (comma-separated): `);

        return {
          ...options,
          order: order
            .split(',')
            .map((value) => value.trim())
            .filter((value) => value.length > 0),
        };
      }

      case 'trace-span': {
        if (
          options.spanKind !== undefined ||
          options.spanName !== undefined ||
          options.spanStatus !== undefined ||
          options.attribute !== undefined
        ) {
          return options;
        }

        const kind = yield* ask(prompt, `${preview('trace', 'span')}Span kind [other]: `);

        return { ...options, spanKind: kind.trim() || 'other' };
      }

      default:
        return options;
    }
  });

export { promptPresetFields, promptValueOperator, type GuidedMetricFields };
