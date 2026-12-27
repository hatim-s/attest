import type * as Effect from 'effect/Effect';
import type * as CloudAdapter from '@tasdiq/local/cloud';

type CloudOperation =
  | 'createCloudProject'
  | 'createCloudProjectToken'
  | 'getCloudRun'
  | 'listCloudProjects'
  | 'listCloudProjectTokens';

type Reply<Operation extends CloudOperation> = Effect.Success<
  ReturnType<(typeof CloudAdapter)[Operation]>
>;

/*
 * The cloud API calls every identity `id` and wraps each reply in its own key. These projections
 * give the CLI results the names that every other command uses.
 */

const toCloudRunResult = <Response extends Reply<'getCloudRun'>>({
  run: { id, ...run },
  ...rest
}: Response) => ({ run_id: id, ...run, ...rest });

const toCloudProjectResult = ({ project: { id, ...project } }: Reply<'createCloudProject'>) => ({
  project_id: id,
  ...project,
});

const toCloudProjectList = ({ projects }: Reply<'listCloudProjects'>) => ({
  resource_type: 'project' as const,
  items: projects.map((project) => toCloudProjectResult({ project })),
});

const toCreatedTokenResult = ({
  token: { id, ...token },
  secret,
}: Reply<'createCloudProjectToken'>) => ({ token_id: id, ...token, secret });

const toTokenList = ({ tokens }: Reply<'listCloudProjectTokens'>) => ({
  resource_type: 'token' as const,
  items: tokens.map(({ id, ...token }) => ({ token_id: id, ...token })),
});

export {
  toCloudProjectList,
  toCloudProjectResult,
  toCloudRunResult,
  toCreatedTokenResult,
  toTokenList,
};
