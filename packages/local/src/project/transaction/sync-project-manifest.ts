import * as Effect from 'effect/Effect';
import { contentHash } from '@attest/core';
import type { ProjectManifest } from '@attest/contracts';

import { PROJECT_MANIFEST_FILE } from '../discover-project.js';
import { loadProject } from '../project-loader/index.js';
import { prepareProjectCandidate } from './candidate-project.js';
import { withProjectLock } from './project-lock.js';
import { ProjectTransactionError } from './project-transaction-error.js';
import { scanAuthoredProject } from './scan-authored-project.js';
import { prepareTransaction, recoverProjectTransactions } from './transaction-journal.js';
import { runPreparedTransaction } from './transactional-writer.js';
import type { SemanticProjectOperation } from './transaction-types.js';

const manifestResources = (manifest: ProjectManifest) => [
  { type: 'agent' as const, entries: manifest.resources.agents },
  { type: 'test' as const, entries: manifest.resources.tests },
  { type: 'metric' as const, entries: manifest.resources.metrics },
  { type: 'dataset' as const, entries: manifest.resources.datasets },
];

/** Compares the old commitments with disk. Old authored field values are not in the manifest. */
const manifestChanges = (
  before: ProjectManifest,
  after: ProjectManifest,
): SemanticProjectOperation[] =>
  manifestResources(before).flatMap(({ type, entries }) => {
    const old = new Map(
      entries.map((entry) => [
        entry.id,
        'content_hash' in entry
          ? entry.content_hash
          : contentHash([entry.metadata_content_hash, entry.data_content_hash]),
      ]),
    );

    const next = new Map(
      manifestResources(after)
        .find((entry) => entry.type === type)
        ?.entries.map((entry) => [
          entry.id,
          'content_hash' in entry
            ? entry.content_hash
            : contentHash([entry.metadata_content_hash, entry.data_content_hash]),
        ]),
    );

    return [...new Set([...old.keys(), ...next.keys()])].sort().flatMap((id) => {
      const previous = old.get(id);
      const current = next.get(id);

      if (previous === current) return [];

      return [
        {
          op:
            previous === undefined
              ? ('add' as const)
              : current === undefined
                ? ('remove' as const)
                : ('update' as const),
          resource: { type, id },
          changes:
            previous === undefined || current === undefined
              ? []
              : [{ change: 'update' as const, path: '/content_hash' }],
          old_content_hash: previous,
          new_content_hash: current,
          references_added: [],
          references_removed: [],
        },
      ];
    });
  });

/** Captures the reviewed manifest and every current authored resource in one preview. */
const previewProjectSync = Effect.fn('previewProjectSync')(function* (root: string) {
  const { project, manifestHash } = yield* scanAuthoredProject(root);

  const candidate = yield* Effect.try({
    try: () => prepareProjectCandidate(project),
    catch: (cause) =>
      cause instanceof ProjectTransactionError
        ? cause
        : new ProjectTransactionError(
            'project_invalid',
            'Could not validate the scanned project.',
            { cause },
          ),
  });

  return {
    manifestHash,
    candidate,
    operations: manifestChanges(project.project, candidate.project.project),
  };
});

/** Publishes only the manifest, under the project lock and the ordinary recovery journal. */
const commitProjectSync = Effect.fn('commitProjectSync')(function* (
  root: string,
  preview: Effect.Success<ReturnType<typeof previewProjectSync>>,
) {
  const manifest = preview.candidate.files.get(PROJECT_MANIFEST_FILE);

  if (manifest === undefined)
    return yield* new ProjectTransactionError(
      'project_transaction_failed',
      'Sync candidate has no manifest.',
    );

  const checkPreview = () =>
    Effect.gen(function* () {
      const current = yield* previewProjectSync(root);

      if (
        current.manifestHash !== preview.manifestHash ||
        current.candidate.files.get(PROJECT_MANIFEST_FILE)?.canonicalHash !== manifest.canonicalHash
      )
        return yield* new ProjectTransactionError(
          'project_changed',
          'Authored files changed after the sync preview.',
        );
    });

  yield* withProjectLock(root, (lock) =>
    Effect.gen(function* () {
      yield* recoverProjectTransactions(root, lock);
      yield* checkPreview();

      if (manifest.canonicalHash === preview.manifestHash) return;

      const prepared = yield* prepareTransaction(root, [
        {
          path: PROJECT_MANIFEST_FILE,
          type: 'write',
          contents: manifest.contents,
        },
      ]);

      yield* runPreparedTransaction({
        root,
        prepared,
        beforePublish: checkPreview,
        verify: () =>
          Effect.gen(function* () {
            const loaded = yield* loadProject({ project: root });

            const verified = yield* previewProjectSync(root);

            if (
              loaded.projectHash !== preview.candidate.projectHash ||
              verified.operations.length > 0
            )
              return yield* new ProjectTransactionError(
                'project_changed',
                'Authored files changed during sync.',
              );
          }),
      });
    }),
  );
});

export { commitProjectSync, previewProjectSync };
