import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import type * as CloudAdapter from '@tasdiq/local/cloud';
import { createEvalRunRequest, type EvalRunRequestFields } from '../eval/eval-request.js';
import {
  addEvalSelectionOptions,
  evalSelectionFields,
  type EvalSelectionOptions,
} from '../eval/eval-selection-options.js';
import type { Command } from 'commander';
import { setCliCommandHelpMetadata } from '../../help/command-help.js';
import { TasdiqCliError } from '../../errors/cli-error.js';
import { renderResult } from '../shared/command-result.js';
import { addCommonOptions, promptContext, type CommonCliOptions } from '../shared/cli-options.js';
import {
  toCloudProjectList,
  toCloudProjectResult,
  toCloudRunResult,
  toCreatedTokenResult,
  toTokenList,
} from './cloud-results.js';
import type { CommandContext, CommandProgram } from '../shared/command-context.js';
import { localAgent, localCloud } from '../shared/local-modules.js';

type LoginOptions = CommonCliOptions & {
  url: Parameters<typeof CloudAdapter.loginCloud>[0]['baseUrl'];
};

type PullOptions = CommonCliOptions & {
  revision?: Parameters<typeof CloudAdapter.pullCloudProject>[0]['revisionId'];
};

type PushOptions = CommonCliOptions & {
  confirmNoSecrets?: boolean;
};

type RunOptions = PullOptions &
  Pick<EvalRunRequestFields, 'all' | 'sample' | 'seed' | 'concurrency' | 'timeout'> &
  EvalSelectionOptions & {
    idempotencyKey?: Parameters<typeof CloudAdapter.runCloud>[0]['idempotencyKey'];
  };

type EventsOptions = CommonCliOptions & {
  after: string;
};

/** Registers terminal translation only; the local cloud adapter owns authentication and state. */
const registerCloudCommands = ({
  signal: commandSignal,
  submit,
  program,
  io,
  workingDirectory,
  credentialPath,
  interaction,
  services,
}: CommandContext): void => {
  /** Loads the local cloud adapter when a cloud command runs; host overrides replace its functions. */
  const adapter = Effect.map(localCloud, (module) => ({ ...module, ...services?.cloud }));

  /** Runs one adapter operation after the adapter loads. */
  const withAdapter = <A, E, R>(
    operation: (cloud: Effect.Success<typeof adapter>) => Effect.Effect<A, E, R>,
  ) => Effect.flatMap(adapter, operation);

  const cloud = program
    .command('cloud')
    .description('Authenticate, sync projects, and manage hosted evaluations.');

  const command = (
    name: string,
    description: string,
    { example, parent = cloud }: { example: string; parent?: Command },
  ) => {
    const registered = addCommonOptions(parent.command(name).description(description));
    setCliCommandHelpMetadata(registered, { examples: [example] });

    return registered;
  };

  type CloudOperation<A> = Effect.Effect<
    A,
    Effect.Error<CommandProgram>,
    Effect.Services<CommandProgram>
  >;

  /** Runs a cloud command in the CLI root and renders its result after success. */
  const submitResult = <A>(
    name: string,
    options: CommonCliOptions,
    operation: CloudOperation<A>,
    human: (result: A) => string = (result) => JSON.stringify(result, undefined, 2),
  ): void =>
    submit(
      Effect.map(operation, (result) => {
        io.output(renderResult(`cloud.${name}`, options.output ?? 'human', result, human));
      }),
    );

  const action =
    <Options extends CommonCliOptions, A>(
      name: string,
      operation: (options: Options) => CloudOperation<A>,
    ) =>
    (options: Options): void =>
      submitResult(name, options, operation(options));

  const argumentAction =
    <Argument, Options extends CommonCliOptions, A>(
      name: string,
      operation: (argument: Argument, options: Options) => CloudOperation<A>,
    ) =>
    (argument: Argument, options: Options): void =>
      submitResult(name, options, operation(argument, options));

  const client = withAdapter((cloud) => cloud.authenticatedCloudClient(credentialPath));

  const projectContext = (options: CommonCliOptions) =>
    Effect.map(client, (client) => ({ workingDirectory, project: options.project, client }));

  /** Keeps command authentication and linked-project lookup in the same submitted operation. */
  const linkedProject = (options: CommonCliOptions) =>
    Effect.gen(function* () {
      const context = yield* projectContext(options);

      const { projectId, revisionId } = yield* withAdapter((cloud) =>
        cloud.resolveCloudProject(context),
      );

      return { client: context.client, projectId, revisionId };
    });

  command('upload', 'Upload a finished local run and print its dashboard URL.', {
    example: 'tasdiq cloud upload latest --output json',
  })
    .argument('[run-id]', 'run id, or `latest` (the default)')
    .action((runId: string | undefined, options: CommonCliOptions) =>
      submitResult(
        'upload',
        options,
        Effect.gen(function* () {
          const context = yield* projectContext(options);

          const project = yield* withAdapter((cloud) =>
            cloud.resolveCloudUploadProject({ ...context, signal: commandSignal }),
          );

          return yield* withAdapter((cloud) =>
            cloud.uploadCloudRun({ ...project, runId, onRepair: io.error }),
          );
        }),
        ({ url }) => url,
      ),
    );

  const tokens = cloud
    .command('token')
    .description('Manage project upload tokens with a device session.');

  command('create', 'Print a new upload token once.', {
    example: 'tasdiq cloud token create --name ci',
    parent: tokens,
  })
    .requiredOption('--name <name>', 'token name')
    .action(
      action('token.create', (options: CommonCliOptions & { name: string }) =>
        Effect.flatMap(projectContext(options), (context) =>
          withAdapter((cloud) =>
            Effect.map(
              cloud.createCloudProjectToken({ ...context, name: options.name }),
              toCreatedTokenResult,
            ),
          ),
        ),
      ),
    );
  command('list', 'List project token metadata.', {
    example: 'tasdiq cloud token list --output json',
    parent: tokens,
  }).action(
    action('token.list', (options: CommonCliOptions) =>
      Effect.flatMap(projectContext(options), (context) =>
        withAdapter((cloud) => Effect.map(cloud.listCloudProjectTokens(context), toTokenList)),
      ),
    ),
  );
  command('revoke', 'Revoke a project upload token.', {
    example: 'tasdiq cloud token revoke <token-id>',
    parent: tokens,
  })
    .argument('<token-id>', 'id from `tasdiq cloud token list`')
    .action(
      argumentAction('token.revoke', (tokenId: string, options: CommonCliOptions) =>
        Effect.flatMap(projectContext(options), (context) =>
          withAdapter((cloud) => cloud.revokeCloudProjectToken({ ...context, tokenId })),
        ),
      ),
    );

  const projects = cloud.command('project').description('List or create cloud projects.');

  command('list', 'List projects available to this account.', {
    example: 'tasdiq cloud project list --output json',
    parent: projects,
  }).action(
    action('project.list', () =>
      Effect.flatMap(client, (client) =>
        withAdapter((cloud) => Effect.map(cloud.listCloudProjects(client), toCloudProjectList)),
      ),
    ),
  );
  command('create', 'Create a project before linking a local directory.', {
    example: 'tasdiq cloud project create Support',
    parent: projects,
  })
    .argument('<name>', 'display name of the new project')
    .action(
      argumentAction('project.create', (name: string) =>
        Effect.flatMap(client, (client) =>
          withAdapter((cloud) =>
            Effect.map(cloud.createCloudProject(client, name), toCloudProjectResult),
          ),
        ),
      ),
    );
  command('login', 'Approve a revocable CLI session in your cloud account.', {
    example: 'tasdiq cloud login --url https://tasdiq.example.com',
  })
    .requiredOption('--url <origin>', 'cloud HTTPS origin')
    .action(
      action('login', (options: LoginOptions) =>
        withAdapter((cloud) =>
          cloud.loginCloud({
            baseUrl: options.url,
            credentialPath,
            signal: commandSignal,
            onDevice: ({ verification_uri, user_code }) =>
              io.error(`Approve CLI access at ${verification_uri}\nCode: ${user_code}`),
          }),
        ),
      ),
    );
  command('logout', 'Revoke the cloud session and remove its local token.', {
    example: 'tasdiq cloud logout',
  }).action(action('logout', () => withAdapter((cloud) => cloud.logoutCloud(credentialPath))));
  command('link', 'Link this local project to a cloud project.', {
    example: 'tasdiq cloud link <project-id>',
  })
    .argument('<project-id>', 'id from `tasdiq cloud project list`')
    .action(
      argumentAction('link', (projectId: string, options: CommonCliOptions) =>
        Effect.flatMap(projectContext(options), (context) =>
          withAdapter((cloud) => cloud.linkCloudProject({ ...context, projectId })),
        ),
      ),
    );
  command(
    'push',
    'Upload an immutable revision, and bundle the metrics that import helpers or packages. Project definitions and datasets persist until deleted.',
    { example: 'tasdiq cloud push --confirm-no-secrets' },
  )
    .option(
      '--confirm-no-secrets',
      'confirm that the project files and metric builds contain no secrets',
    )
    .action(
      action('push', (options: PushOptions) =>
        Effect.flatMap(projectContext(options), (context) =>
          withAdapter((cloud) =>
            cloud.pushCloudProject({
              ...context,
              acknowledgeNoSecrets: options.confirmNoSecrets === true,
            }),
          ),
        ),
      ),
    );
  command('pull', 'Pull a cloud revision with local conflict checks.', {
    example: 'tasdiq cloud pull',
  })
    .option('--revision <id>', 'specific immutable revision; default current')
    .action(
      action('pull', (options: PullOptions) =>
        Effect.flatMap(projectContext(options), (context) =>
          withAdapter((cloud) =>
            cloud.pullCloudProject({ ...context, revisionId: options.revision }),
          ),
        ),
      ),
    );
  addEvalSelectionOptions(
    command('run', 'Submit a hosted evaluation against the linked revision.', {
      example: 'tasdiq cloud run --all --output json',
    })
      .argument('[test-id...]', 'test ids to run')
      .option('--all', 'run all tests'),
  )
    .option('--sample <count>', 'sample the matching cases')
    .option('--seed <seed>', 'sampling seed; requires --sample')
    .option('--concurrency <count>', 'parallel cases')
    .option('--timeout <duration>', 'complete eval run timeout')
    .option('--revision <id>', 'uploaded revision; default linked revision')
    .option(
      '--idempotency-key <key>',
      'stable retry key; retain it when reconnecting after submission',
    )
    .action(
      argumentAction('run', (testIds: string[], options: RunOptions) =>
        Effect.gen(function* () {
          if (options.all && testIds.length)
            return yield* Effect.fail(new TasdiqCliError('cli_usage', 'Pass --all or test ids.'));

          if (!options.all && !testIds.length)
            return yield* Effect.fail(
              new TasdiqCliError('cli_missing_input', 'Pass --all or test ids.'),
            );
          const { client, projectId, revisionId: linkedRevision } = yield* linkedProject(options);
          const revisionId = options.revision ?? linkedRevision;

          if (!revisionId)
            return yield* Effect.fail(
              new TasdiqCliError(
                'cli_missing_input',
                'Push the project before running it in the cloud.',
              ),
            );

          const { validateCommandRequest } = yield* localAgent;

          const draft = yield* createEvalRunRequest(
            {
              all: options.all,
              testIds,
              ...evalSelectionFields(options),
              sample: options.sample,
              seed: options.seed,
              concurrency: options.concurrency,
              timeout: options.timeout,
            },
            promptContext({ nonInteractive: true }, interaction, commandSignal),
          );

          const request = yield* validateCommandRequest('eval.run', draft);

          const idempotencyKey = options.idempotencyKey ?? randomUUID();
          // Print the key before submission so a lost response can be retried safely.
          io.error(`Cloud submission retry key: ${idempotencyKey}`);

          const result = yield* withAdapter((cloud) =>
            cloud.runCloud({ client, projectId, revisionId, request, idempotencyKey }),
          );

          return { idempotency_key: idempotencyKey, ...toCloudRunResult(result) };
        }),
      ),
    );

  const runActions = {
    status: {
      description: 'Show whether a hosted run is queued, running or finished.',
      operation: 'getCloudRun',
    },
    cancel: { description: 'Cancel a hosted run.', operation: 'cancelCloudRun' },
    result: {
      description:
        'Show the summary of a finished hosted run, and whether its raw evidence has expired.',
      operation: 'getCloudRunResult',
    },
  } as const;

  for (const [action, { description, operation }] of Object.entries(runActions)) {
    command(action, description, { example: `tasdiq cloud ${action} <run-id> --output json` })
      .argument('<run-id>', 'hosted run id')
      .action(
        argumentAction(action, (runId: string, options: CommonCliOptions) =>
          Effect.gen(function* () {
            const { client, projectId } = yield* linkedProject(options);

            return toCloudRunResult(
              yield* withAdapter((cloud) => cloud[operation](client, projectId, runId)),
            );
          }),
        ),
      );
  }

  command('events', 'Read persisted events and a cursor for reconnection.', {
    example: 'tasdiq cloud events <run-id> --after 42 --output json',
  })
    .argument('<run-id>', 'hosted run id')
    .option('--after <sequence>', 'last received sequence', '0')
    .action(
      argumentAction('events', (runId: string, options: EventsOptions) =>
        Effect.flatMap(linkedProject(options), ({ client, projectId }) =>
          withAdapter((cloud) =>
            cloud.cloudEvents({ client, projectId, runId, after: Number(options.after) }),
          ),
        ),
      ),
    );
};

export { registerCloudCommands };
