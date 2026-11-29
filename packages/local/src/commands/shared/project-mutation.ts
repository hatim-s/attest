import type { LocalError } from '../../errors/index.js';
import * as Effect from 'effect/Effect';
import { loadProject, type LoadedProject } from '../../project/project-loader/index.js';
import {
  applyProjectMutation,
  ProjectTransactionError,
  type ProjectMutationRequest,
  type ProjectMutationResult,
} from '../../project/transaction/index.js';
import { loadCommandProject } from '../project/load-command-project.js';

type PreparedProjectMutation = Pick<ProjectMutationRequest, 'candidate' | 'renames' | 'warnings'>;

type MutationRequest = { dry_run?: boolean; if_project_hash?: string };

type ExecuteProjectMutationOptions = {
  confirm?: (preview: ProjectMutationResult) => Effect.Effect<void, LocalError>;
  loaded: LoadedProject;
  request: MutationRequest;
  mutation: PreparedProjectMutation;
};

/** Loads a test or metric authoring snapshot without recovering journals during a preview. */
const loadMutationProject = (options: {
  project?: string;
  request: MutationRequest;
  workingDirectory: string;
}) => {
  const { project, workingDirectory } = options;

  return options.request.dry_run === true
    ? loadProject({ project, workingDirectory })
    : loadCommandProject({ project, workingDirectory });
};

/**
 * Previews one complete project mutation and publishes only the exact project state that was
 * reviewed. Dry runs remain write-free; committed writes recheck the preview hash under the lock.
 */
const executeProjectMutation = Effect.fn('executeProjectMutation')(function* (
  options: ExecuteProjectMutationOptions,
) {
  const { loaded, request } = options;

  const mutation = {
    ...options.mutation,
    projectRoot: loaded.root,
  };

  const preview = yield* applyProjectMutation({
    ...mutation,
    dryRun: true,
    expectedProjectHash: request.if_project_hash ?? loaded.projectHash,
  });

  // An explicit hash may match the live project even if the candidate was built from an older snapshot.
  if (preview.projectHashBefore !== loaded.projectHash) {
    return yield* new ProjectTransactionError(
      'project_changed',
      'The project changed after it was read.',
      {
        hint: 'Read the current project hash, rebuild the candidate, and retry.',
        details: { current_hash: preview.projectHashBefore, expected_hash: loaded.projectHash },
      },
    );
  }

  if (request.dry_run === true) return preview;

  if (options.confirm !== undefined) yield* options.confirm(preview);

  return yield* applyProjectMutation({
    ...mutation,
    dryRun: false,
    expectedProjectHash: preview.projectHashBefore,
  });
});

export { executeProjectMutation, loadMutationProject };
