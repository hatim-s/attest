import * as Effect from 'effect/Effect';
import { createHash } from 'node:crypto';
import { PORTABLE_MAX_UPLOAD_BYTES, tryOwned, type PortableProjectBundle } from '@tasdiq/contracts';
import { EvalResolutionError, resolvePortableProject } from '@tasdiq/core';
import { LocalError } from '../errors/index.js';
import { discoverProject } from '../project/discover-project.js';
import { CLOUD_LINK_PATH } from '../project/state-directory.js';
import { loadProject } from '../project/project-loader/index.js';
import { withProjectLock } from '../project/transaction/project-lock.js';
import { resolveSafeProjectPath } from '../project/transaction/project-path.js';
import {
  prepareTransaction,
  readByteHash,
  recoverProjectTransactions,
  type TransactionFileChange,
} from '../project/transaction/transaction-journal.js';
import { runPreparedTransaction } from '../project/transaction/transactional-writer.js';
import { createCloudBundle, refuseLargeBundle } from './cloud-bundle.js';
import {
  resolveCloudProjectAtRoot,
  writeCloudLink,
  serializeCloudLink,
  type CloudLink,
  type CloudProjectOptions,
} from './link.js';
import { describeContents } from './metric-build/index.js';
import { revisionResponseSchema, revisionBundleSchema } from './protocol.js';

const byteHash = (contents: string): string => createHash('sha256').update(contents).digest('hex');

const contentHashes = (files: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([path, contents]) => [path, byteHash(contents)]));

/** Lists the entries whose hash is new or different. */
const changedPaths = (
  hashes: Record<string, string>,
  synchronized: Record<string, string> = {},
): string[] => Object.keys(hashes).filter((path) => hashes[path] !== synchronized[path]);

/** Records what a revision holds, so the next push or pull can tell what changed since. */
const synchronizedLink = (
  link: CloudLink,
  revisionId: string,
  { files, metric_builds: builds }: PortableProjectBundle,
): CloudLink => ({
  ...link,
  revision_id: revisionId,
  file_hashes: contentHashes(files),
  build_hashes: builds === undefined ? undefined : contentHashes(builds),
});

/** Asks to confirm a push that has something new, and names what goes into each changed build. */
const missingConfirmation = (
  link: CloudLink,
  { bundle, builds }: Effect.Success<ReturnType<typeof createCloudBundle>>,
): LocalError | undefined => {
  const fileHashes = contentHashes(bundle.files);
  const changedBuilds = changedPaths(contentHashes(bundle.metric_builds), link.build_hashes);

  const isUnchanged =
    changedBuilds.length === 0 &&
    changedPaths(fileHashes, link.file_hashes).length === 0 &&
    changedPaths(link.file_hashes, fileHashes).length === 0;

  if (isUnchanged) return undefined;

  return new LocalError(
    'cli_usage',
    changedBuilds.length === 0
      ? 'Cloud push requires confirmation that changed authored files contain no secrets.'
      : 'Cloud push requires confirmation that changed files and metric builds contain no secrets.',
    {
      path: '--confirm-no-secrets',
      details:
        changedBuilds.length === 0
          ? undefined
          : {
              diagnostics: builds
                .filter(({ script }) => changedBuilds.includes(script))
                .map((build) => ({ source: build.script, message: describeContents(build) })),
            },
      hint: 'Read the resource files, case data and metric code first, then pass --confirm-no-secrets.',
    },
  );
};

/**
 * Uploads an immutable revision after explicit acknowledgement that its authored files and metric
 * builds contain no secrets.
 */
const pushCloudProject = Effect.fn('pushCloudProject')(function* (
  options: CloudProjectOptions & {
    acknowledgeNoSecrets?: boolean;
  },
) {
  const { root } = yield* discoverProject(options);

  return yield* withProjectLock(
    root,
    (lock) =>
      Effect.gen(function* () {
        yield* recoverProjectTransactions(root, lock);
        const { link, projectId } = yield* resolveCloudProjectAtRoot(root, options.client);
        const created = yield* createCloudBundle(yield* loadProject({ project: root }));
        const { bundle, builds } = created;

        const confirmation =
          options.acknowledgeNoSecrets === true ? undefined : missingConfirmation(link, created);

        if (confirmation !== undefined) return yield* confirmation;

        const payload = { bundle, parent_revision_id: link.revision_id ?? null };

        if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > PORTABLE_MAX_UPLOAD_BYTES) {
          return yield* refuseLargeBundle(
            `Cloud revision exceeds the ${PORTABLE_MAX_UPLOAD_BYTES / (1024 * 1024)} MiB upload limit.`,
            builds,
          );
        }

        const response = yield* options.client.request(
          'POST',
          `/v1/projects/${encodeURIComponent(projectId)}/revisions`,
          { schema: revisionResponseSchema, body: payload },
        );

        if (response.revision.project_id !== projectId) {
          return yield* new LocalError(
            'project_invalid',
            'Cloud returned a revision for another project.',
          );
        }

        yield* writeCloudLink(root, synchronizedLink(link, response.revision.id, bundle));

        return {
          project_id: projectId,
          revision_id: response.revision.id,
          file_count: Object.keys(bundle.files).length,
          metric_builds: builds.map(({ script, bytes, projectFiles, linkedFiles, packages }) => ({
            script,
            bytes,
            files: [...projectFiles, ...linkedFiles],
            packages,
          })),
        };
      }),
    () => ({ committed: true }),
  );
}, Effect.uninterruptible);

/** Compares every overwritten or removed path with its synchronized base before staging writes. */
const planPullChanges = Effect.fn('planPullChanges')(function* (
  root: string,
  base: Record<string, string>,
  files: Record<string, string>,
) {
  const changes: TransactionFileChange[] = [];
  const conflicts: string[] = [];

  for (const path of new Set([...Object.keys(base), ...Object.keys(files)])) {
    const destination = yield* resolveSafeProjectPath(root, path);
    const currentHash = yield* readByteHash(destination);
    const next = files[path];
    const nextHash = next === undefined ? null : byteHash(next);

    if (currentHash !== nextHash && currentHash !== (base[path] ?? null)) {
      conflicts.push(path);
      continue;
    }

    if (currentHash !== nextHash || path === 'tasdiq.project.json') {
      changes.push(
        next === undefined ? { path, type: 'remove' } : { path, type: 'write', contents: next },
      );
    }
  }

  if (conflicts.length > 0) {
    return yield* new LocalError('project_changed', 'Cloud pull would overwrite local changes.', {
      details: { conflicts },
      hint: 'Preserve or reconcile these files before pulling. Pull never discards local changes.',
    });
  }

  return changes.sort((left, right) =>
    left.path === 'tasdiq.project.json'
      ? 1
      : right.path === 'tasdiq.project.json'
        ? -1
        : left.path.localeCompare(right.path),
  );
});

/** Pulls one validated revision using the existing recoverable transaction journal. */
const pullCloudProject = Effect.fn('pullCloudProject')(function* (
  options: CloudProjectOptions & {
    revisionId?: string;
  },
) {
  const { root } = yield* discoverProject(options);

  return yield* withProjectLock(
    root,
    (lock) =>
      Effect.gen(function* () {
        yield* recoverProjectTransactions(root, lock);
        const { link, projectId } = yield* resolveCloudProjectAtRoot(root, options.client);

        const selected =
          options.revisionId === undefined ? 'current' : encodeURIComponent(options.revisionId);

        const response = yield* options.client.request(
          'GET',
          `/v1/projects/${encodeURIComponent(projectId)}/revisions/${selected}`,
          { schema: revisionBundleSchema },
        );

        if (
          response.revision.project_id !== projectId ||
          (options.revisionId !== undefined && response.revision.id !== options.revisionId)
        ) {
          return yield* new LocalError(
            'project_invalid',
            'Cloud returned a different project or revision.',
          );
        }

        yield* tryOwned(EvalResolutionError, () => resolvePortableProject(response.bundle));
        const changes = yield* planPullChanges(root, link.file_hashes, response.bundle.files);

        const prepared = yield* prepareTransaction(root, changes, {
          completion: {
            path: CLOUD_LINK_PATH,
            contents: serializeCloudLink(
              synchronizedLink(link, response.revision.id, response.bundle),
            ),
          },
        });

        yield* runPreparedTransaction({
          root,
          prepared,
          beforePublish: () =>
            Effect.gen(function* () {
              // A non-Tasdiq editor may write after conflict planning but before staging.
              for (const entry of prepared.journal.entries) {
                const incoming = response.bundle.files[entry.path];
                const nextHash = incoming === undefined ? null : byteHash(incoming);

                if (
                  entry.original_hash !== (link.file_hashes[entry.path] ?? null) &&
                  entry.original_hash !== nextHash
                ) {
                  return yield* new LocalError(
                    'project_changed',
                    'A local file changed while cloud pull was staging.',
                    { file: entry.path },
                  );
                }
              }
            }),
          verify: () => loadProject({ project: root }),
        });

        return {
          project_id: projectId,
          revision_id: response.revision.id,
          file_count: Object.keys(response.bundle.files).length,
        };
      }),
    () => ({ committed: true }),
  );
}, Effect.uninterruptible);

export { planPullChanges, pullCloudProject, pushCloudProject };
