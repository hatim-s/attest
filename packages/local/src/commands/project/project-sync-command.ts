import * as Effect from 'effect/Effect';
import type { CommandRequest } from '@attest/contracts';

import { LocalError } from '../../errors/index.js';
import { discoverProject } from '../../project/discover-project.js';
import {
  commitProjectSync,
  previewProjectSync,
} from '../../project/transaction/sync-project-manifest.js';
import type { CommandResult, MutationResult } from '../shared/command-result.js';
import type { Prompt } from '../shared/prompt.js';
import { recoverProjectForCommand } from './load-command-project.js';

type ProjectSyncOptions = {
  project?: string;
  prompt?: Prompt;
  workingDirectory: string;
  request: Extract<CommandRequest, { command: 'project.sync' }>;
};

/** Reviews authored changes and accepts the exact preview into the manifest. */
const runProjectSyncCommand = Effect.fn('runProjectSyncCommand')(function* (
  options: ProjectSyncOptions,
) {
  const { root } = yield* discoverProject(options);
  const { request } = options;
  const dryRun = request.dry_run === true;
  yield* recoverProjectForCommand(root, !dryRun);
  const preview = yield* previewProjectSync(root);

  if (request.if_project_hash !== undefined && request.if_project_hash !== preview.authoredHash)
    return yield* new LocalError(
      'project_changed',
      'Authored files changed since the sync preview.',
      {
        hint: 'Run project sync --dry-run again and pass its authored_project_hash to --if-project-hash.',
      },
    );

  if (!dryRun && preview.operations.length > 0 && request.yes !== true) {
    if (options.prompt === undefined)
      return yield* new LocalError('cli_missing_input', 'Project sync requires confirmation.', {
        hint: 'Review attest project sync --dry-run, then pass --yes or set yes: true in JSON.',
      });

    const lines = preview.operations.map(
      ({ op, resource }) => `${op} ${resource.type} ${resource.id}`,
    );

    const answer = yield* options.prompt(
      `${lines.join('\n')}\nAccept these authored changes? [y/N]: `,
    );

    if (!/^y(?:es)?$/iu.test(answer.trim()))
      return yield* new LocalError('cancelled', 'Project sync was not confirmed.');
  }

  if (!dryRun) yield* commitProjectSync(root, preview);

  return {
    operation: 'mutation' as const,
    projectHashBefore: preview.projectHashBefore,
    projectHashAfter: preview.candidate.projectHash,
    result: {
      committed: !dryRun,
      dry_run: dryRun,
      resource: { type: 'project', id: preview.candidate.project.project.project_id },
      operations: preview.operations,
      sync_preview: {
        manifest_hash_before: preview.manifestHash,
        authored_project_hash: preview.authoredHash,
      },
    },
  } satisfies CommandResult<'mutation', MutationResult>;
});

export { runProjectSyncCommand };
