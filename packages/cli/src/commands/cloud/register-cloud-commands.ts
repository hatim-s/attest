import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import * as cloudAdapter from '@attest/local/cloud';
import { createEvalRunRequest, type EvalRunRequestFields } from '../eval/eval-request.js';
import {
  addEvalSelectionOptions,
  evalSelectionFields,
  type EvalSelectionOptions,
} from '../eval/eval-selection-options.js';
import { AttestCliError } from '../../errors/cli-error.js';
import { renderResult } from '../shared/command-result.js';
import { addCommonOptions, promptContext, type CommonCliOptions } from '../shared/cli-options.js';
import type { CommandContext, CommandProgram } from '../shared/command-context.js';

type LoginOptions = CommonCliOptions & {
  url: Parameters<typeof cloudAdapter.loginCloud>[0]['baseUrl'];
};

type PullOptions = CommonCliOptions & {
  revision?: Parameters<typeof cloudAdapter.pullCloudProject>[0]['revisionId'];
};

type PushOptions = CommonCliOptions & {
  secrets?: boolean;
};

type RunOptions = PullOptions &
  Pick<EvalRunRequestFields, 'all' | 'sample' | 'seed' | 'concurrency' | 'timeout'> &
  EvalSelectionOptions & {
    idempotencyKey?: Parameters<typeof cloudAdapter.runCloud>[0]['idempotencyKey'];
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
  const {
    uploadCloudRun,
    resolveCloudUploadProject,
    createCloudProjectToken,
    listCloudProjectTokens,
    revokeCloudProjectToken,
    authenticatedCloudClient,
    cloudEvents,
    listCloudProjects,
    createCloudProject,
    getCloudRun,
    cancelCloudRun,
    getCloudRunResult,
    linkCloudProject,
    loginCloud,
    logoutCloud,
    pullCloudProject,
    pushCloudProject,
    resolveCloudProject,
    runCloud,
  } = { ...cloudAdapter, ...services?.cloud };

  const cloud = program
    .command('cloud')
    .description('Authenticate, sync projects, and manage hosted evaluations.');

  const output = <TResult>(command: string, options: CommonCliOptions, result: TResult): void => {
    io.output(
      renderResult(`cloud.${command}`, options.output ?? 'human', result, (value) =>
        JSON.stringify(value, undefined, 2),
      ),
    );
  };

  /** Runs a cloud command in the CLI root and renders its result after success. */
  const submitResult = <A>(
    command: string,
    options: CommonCliOptions,
    operation: Effect.Effect<A, Effect.Error<CommandProgram>, Effect.Services<CommandProgram>>,
  ): void => submit(Effect.map(operation, (result) => output(command, options, result)));

  const client = Effect.suspend(() => authenticatedCloudClient(credentialPath));

  const projectContext = (options: CommonCliOptions) =>
    Effect.map(client, (client) => ({ workingDirectory, project: options.project, client }));

  /** Keeps command authentication and linked-project lookup in the same submitted operation. */
  const linkedProject = (options: CommonCliOptions) =>
    Effect.gen(function* () {
      const context = yield* projectContext(options);
      const { projectId, revisionId } = yield* resolveCloudProject(context);

      return { client: context.client, projectId, revisionId };
    });

  addCommonOptions(
    cloud
      .command('upload')
      .description('Upload a finished local run and print its dashboard URL.')
      .argument('[run-id]'),
  ).action((runId: string | undefined, options: CommonCliOptions) =>
    submit(
      Effect.gen(function* () {
        const result = yield* uploadCloudRun({
          ...(yield* resolveCloudUploadProject({
            ...(yield* projectContext(options)),
            signal: commandSignal,
          })),
          runId,
        });

        io.output(
          renderResult('cloud.upload', options.output ?? 'human', result, ({ url }) => url),
        );
      }),
    ),
  );

  const tokens = cloud
    .command('token')
    .description('Manage project upload tokens with a device session.');

  addCommonOptions(
    tokens
      .command('create')
      .description('Print a new upload token once.')
      .requiredOption('--name <name>', 'token name'),
  ).action((options: CommonCliOptions & { name: string }) =>
    submitResult(
      'token.create',
      options,
      Effect.flatMap(projectContext(options), (context) =>
        createCloudProjectToken({ ...context, name: options.name }),
      ),
    ),
  );
  addCommonOptions(tokens.command('list').description('List project token metadata.')).action(
    (options: CommonCliOptions) =>
      submitResult(
        'token.list',
        options,
        Effect.flatMap(projectContext(options), listCloudProjectTokens),
      ),
  );
  addCommonOptions(
    tokens.command('revoke').description('Revoke a project upload token.').argument('<id>'),
  ).action((tokenId: string, options: CommonCliOptions) =>
    submitResult(
      'token.revoke',
      options,
      Effect.flatMap(projectContext(options), (context) =>
        revokeCloudProjectToken({ ...context, tokenId }),
      ),
    ),
  );
  const projects = cloud.command('project').description('List or create cloud projects.');
  addCommonOptions(
    projects.command('list').description('List projects available to this account.'),
  ).action((options: CommonCliOptions) =>
    submitResult('project.list', options, Effect.flatMap(client, listCloudProjects)),
  );
  addCommonOptions(
    projects
      .command('create')
      .description('Create a project before linking a local directory.')
      .argument('<name>'),
  ).action((name: string, options: CommonCliOptions) =>
    submitResult(
      'project.create',
      options,
      Effect.flatMap(client, (client) => createCloudProject(client, name)),
    ),
  );
  addCommonOptions(
    cloud.command('login').description('Approve a revocable CLI session in your cloud account.'),
  )
    .requiredOption('--url <origin>', 'cloud HTTPS origin')
    .action((options: LoginOptions) =>
      submitResult(
        'login',
        options,
        Effect.suspend(() =>
          loginCloud({
            baseUrl: options.url,
            credentialPath,
            signal: commandSignal,
            onDevice: ({ verification_uri, user_code }) =>
              io.error(`Approve CLI access at ${verification_uri}\nCode: ${user_code}`),
          }),
        ),
      ),
    );
  addCommonOptions(
    cloud.command('logout').description('Revoke the cloud session and remove its local token.'),
  ).action((options: CommonCliOptions) =>
    submitResult(
      'logout',
      options,
      Effect.suspend(() => logoutCloud(credentialPath)),
    ),
  );
  addCommonOptions(
    cloud
      .command('link')
      .description('Link this local project to a cloud project.')
      .argument('<project-id>'),
  ).action((projectId: string, options: CommonCliOptions) =>
    submitResult(
      'link',
      options,
      Effect.flatMap(projectContext(options), (context) =>
        linkCloudProject({ ...context, projectId }),
      ),
    ),
  );
  addCommonOptions(
    cloud
      .command('push')
      .description(
        'Upload an immutable revision. Project definitions and datasets persist until deleted.',
      ),
  )
    .option('--no-secrets', 'confirm the project contains no secrets')
    .action((options: PushOptions) =>
      submitResult(
        'push',
        options,
        Effect.flatMap(projectContext(options), (context) =>
          pushCloudProject({ ...context, acknowledgeNoSecrets: options.secrets === false }),
        ),
      ),
    );
  addCommonOptions(
    cloud.command('pull').description('Pull a cloud revision with local conflict checks.'),
  )
    .option('--revision <id>', 'specific immutable revision; default current')
    .action((options: PullOptions) =>
      submitResult(
        'pull',
        options,
        Effect.flatMap(projectContext(options), (context) =>
          pullCloudProject({ ...context, revisionId: options.revision }),
        ),
      ),
    );
  addEvalSelectionOptions(
    addCommonOptions(
      cloud
        .command('run')
        .description('Submit a hosted evaluation against the linked revision.')
        .argument('[test-id...]'),
    ).option('--all', 'run all tests'),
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
    .action((testIds: string[], options: RunOptions) =>
      submitResult(
        'run',
        options,
        Effect.gen(function* () {
          if (options.all && testIds.length)
            return yield* Effect.fail(new AttestCliError('cli_usage', 'Pass --all or test ids.'));

          if (!options.all && !testIds.length)
            return yield* Effect.fail(
              new AttestCliError('cli_missing_input', 'Pass --all or test ids.'),
            );
          const { client, projectId, revisionId: linkedRevision } = yield* linkedProject(options);
          const revisionId = options.revision ?? linkedRevision;

          if (!revisionId)
            return yield* Effect.fail(
              new AttestCliError(
                'cli_missing_input',
                'Push the project before running it in the cloud.',
              ),
            );

          const request = yield* createEvalRunRequest(
            {
              all: options.all,
              testIds,
              ...evalSelectionFields(options),
              sample: options.sample,
              seed: options.seed,
              concurrency: options.concurrency,
              timeout: options.timeout,
              output: 'json',
            },
            promptContext({ nonInteractive: true }, interaction, commandSignal),
          );

          const idempotencyKey = options.idempotencyKey ?? randomUUID();
          // Print the key before submission so a lost response can be retried safely.
          io.error(`Cloud submission retry key: ${idempotencyKey}`);

          const result = yield* runCloud({
            client,
            projectId,
            revisionId,
            request,
            idempotencyKey,
          });

          return { idempotency_key: idempotencyKey, ...result };
        }),
      ),
    );

  const runActions = {
    status: { description: 'Read a hosted run.', operation: getCloudRun },
    cancel: { description: 'Cancel a hosted run.', operation: cancelCloudRun },
    result: {
      description: 'Read a hosted run. Raw evidence expires after five days; summaries persist.',
      operation: getCloudRunResult,
    },
  };

  for (const [action, { description, operation }] of Object.entries(runActions)) {
    addCommonOptions(cloud.command(action).description(description).argument('<run-id>')).action(
      (runId: string, options: CommonCliOptions) =>
        submitResult(
          action,
          options,
          Effect.gen(function* () {
            const { client, projectId } = yield* linkedProject(options);

            return yield* operation(client, projectId, runId);
          }),
        ),
    );
  }

  addCommonOptions(
    cloud
      .command('events')
      .description('Read persisted events and a cursor for reconnection.')
      .argument('<run-id>'),
  )
    .option('--after <sequence>', 'last received sequence', '0')
    .action((runId: string, options: EventsOptions) =>
      submitResult(
        'events',
        options,
        Effect.flatMap(linkedProject(options), ({ client, projectId }) =>
          cloudEvents({ client, projectId, runId, after: Number(options.after) }),
        ),
      ),
    );
};

export { registerCloudCommands };
