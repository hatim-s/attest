import * as Effect from 'effect/Effect';
import { randomUUID } from 'node:crypto';
import { link, open, rename, unlink } from 'node:fs/promises';

import { createDashboardHtml } from '@attest/api';
import type { ReportSnapshot } from '@attest/api/contract';
import { summarizeCaseRecord } from '@attest/core';
import { dashboardHtml } from '@attest/web/embedded';

import { withReadCleanup } from '../store/internal/read-cleanup.js';
import { errnoCode } from '../internal/errno-code.js';
import { LocalError } from '../errors/index.js';
import { prepareEvalProjectFile } from '../commands/eval/eval-project-path.js';
import {
  locateRunStore,
  withProjectRunStore,
  type RunStoreLocation,
} from '../commands/run-store/project-run-store.js';
import { missingRun, resolveRunId } from '../commands/run-store/resolve-run-id.js';
import { withRunNotFound } from '../commands/run-store/run-not-found.js';
import { describeStoreProject } from '../project/describe-store-project.js';
import { readBoundedRunDetails } from '../store/bounded-run-details.js';

// Bound embedded HTML size and the per-case detail queries needed to generate it.
const MAX_REPORT_CASES = 10_000;

type RunReportCommandOptions = RunStoreLocation & {
  force?: boolean;
  outputPath?: string;
  runId: string;
};

/** Materializes one bounded, self-contained run report without overwriting by default. */
const runReportCommand = Effect.fn('runReportCommand')(function* (
  options: RunReportCommandOptions,
) {
  const runWithCases = yield* withRunNotFound(
    () =>
      withProjectRunStore(options, (store) =>
        Effect.gen(function* () {
          const runId = yield* resolveRunId(store, options.runId);

          return yield* readBoundedRunDetails(store, { runId, limit: MAX_REPORT_CASES });
        }),
      ),
    () => missingRun(options.runId),
  );

  if (runWithCases === undefined) return yield* missingRun(options.runId);

  const cases = runWithCases.cases;
  const truncated = runWithCases.totalCaseCount > cases.length;

  // Reports are shared beyond this machine, so the local root path stays out of them.
  const { key, name, projectId } = yield* describeStoreProject(yield* locateRunStore(options));

  const snapshot: ReportSnapshot = {
    generatedAt: new Date().toISOString(),
    project: { key, name, projectId },
    run: runWithCases.run,
    cases: cases.map((record) => ({ record, summary: summarizeCaseRecord(record) })),
    truncated: truncated,
  };

  const outputPath = yield* prepareEvalProjectFile(
    options.workingDirectory,
    options.outputPath ?? `attest-report-${runWithCases.run.id}.html`,
    {
      allowAbsolute: true,
      createDirectories: true,
      errorCode: 'output_write_failed',
      message: 'The report output path is not a safe project file.',
    },
  );

  const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  const outputError = (cause: unknown) =>
    errnoCode(cause) === 'EEXIST'
      ? new LocalError(
          'output_exists',
          `Report already exists at ${outputPath}; pass --force to replace it.`,
          { cause },
        )
      : new LocalError('output_write_failed', `Could not write report to ${outputPath}.`, {
          cause,
        });

  const call = <A>(operation: () => Promise<A>) =>
    Effect.tryPromise({ try: operation, catch: outputError });

  yield* withReadCleanup(
    Effect.gen(function* () {
      const opened = yield* call(() => open(temporaryPath, 'wx', 0o600));
      handle = opened;
      yield* call(() =>
        opened.writeFile(
          createDashboardHtml(dashboardHtml, { kind: 'snapshot', snapshot }),
          'utf8',
        ),
      );
      yield* call(() => opened.sync());
      yield* call(() => opened.close());
      handle = undefined;

      if (options.force === true) yield* call(() => rename(temporaryPath, outputPath));
      else yield* call(() => link(temporaryPath, outputPath));
    }),
    () => [
      ...(handle === undefined ? [] : [call(() => handle!.close())]),
      call(() => unlink(temporaryPath)).pipe(
        Effect.catch((error) =>
          errnoCode(error.cause) === 'ENOENT' ? Effect.void : Effect.fail(error),
        ),
      ),
    ],
  );

  return {
    caseCount: cases.length,
    outputPath,
    runId: runWithCases.run.id,
    totalCaseCount: runWithCases.totalCaseCount,
    truncated: truncated,
  };
});

export { runReportCommand, type RunReportCommandOptions };
