import type { ShowResourceType, ShowTarget } from '@attest/local/project';
import { Argument, Option } from 'commander';
import * as Effect from 'effect/Effect';

import { AttestCliError } from '../../errors/cli-error.js';
import { setCliCommandHelpMetadata } from '../../help/command-help.js';
import { addCommonOptions, outputFormat, type CommonCliOptions } from '../shared/cli-options.js';
import type { CommandContext } from '../shared/command-context.js';
import { renderCommandResult } from '../shared/command-result.js';
import { localProject } from '../shared/local-modules.js';

type ShowCliOptions = CommonCliOptions & {
  cases?: 'all' | 'failing';
  run?: string;
  test?: string;
};

/** Rejects a flag that the shown resource would silently ignore. */
const showTarget = Effect.fn('showTarget')(function* (
  resourceType: ShowResourceType,
  id: string,
  options: ShowCliOptions,
) {
  const scopedFlags = [
    { flag: '--cases', value: options.cases, resource: 'run' },
    { flag: '--run', value: options.run, resource: 'case' },
    { flag: '--test', value: options.test, resource: 'case' },
  ] as const;

  const misplaced = scopedFlags.find(
    ({ value, resource }) => value !== undefined && resource !== resourceType,
  );

  if (misplaced !== undefined)
    return yield* new AttestCliError(
      'cli_usage',
      `\`${misplaced.flag}\` works only with \`attest show ${misplaced.resource}\`.`,
      { path: misplaced.flag, hint: 'Run `attest help show --output json` for its options.' },
    );

  const target: ShowTarget =
    resourceType === 'run'
      ? { resourceType, id, cases: options.cases ?? 'failing' }
      : resourceType === 'case'
        ? { resourceType, id, runId: options.run, testId: options.test }
        : { resourceType, id };

  return target;
});

/** Registers `show`, which reads one authored resource, one stored run or one stored case. */
const registerShowCommand = (context: CommandContext): void => {
  const show = addCommonOptions(
    context.program.command('show').description('Show one project resource, run or case result.'),
  )
    .addArgument(
      new Argument('<resource>', 'resource type').choices([
        'agent',
        'test',
        'dataset',
        'metric',
        'run',
        'case',
      ]),
    )
    .argument('<id>', 'resource id; a run id may be `latest`')
    .addOption(
      new Option('--cases <filter>', 'which cases of a run to list (default: failing)').choices([
        'all',
        'failing',
      ]),
    )
    .option('--run <run-id>', 'run to read a case from (default: the latest that contains it)')
    .option('--test <test-id>', 'test the case belongs to, when several share the case id')
    .action((resourceType: ShowResourceType, id: string, options: ShowCliOptions) =>
      context.submit(
        Effect.gen(function* () {
          const target = yield* showTarget(resourceType, id, options);
          const { runShowCommand } = yield* localProject;

          const result = yield* runShowCommand({
            onRepair: context.io.error,
            ...target,
            project: options.project,
            workingDirectory: context.workingDirectory,
          });

          context.io.output(renderCommandResult('show', outputFormat(options), result));
        }),
      ),
    );

  setCliCommandHelpMetadata(show, {
    examples: [
      'attest show run latest',
      'attest show run latest --cases all --output json',
      'attest show case refund-basic',
      'attest show case refund-basic --test refund --run 01ARZ3NDEKTSV4RRFFQ69G5FAV --output json',
    ],
    constraints: [
      '--cases works only with `show run`; --run and --test work only with `show case`.',
      'A case id shared by several tests needs --test.',
    ],
  });
};

export { registerShowCommand };
