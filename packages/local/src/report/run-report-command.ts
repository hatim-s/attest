import * as Effect from 'effect/Effect';

import { createDashboardHtml } from '@attest/api';
import type { ReportSnapshot } from '@attest/api/contract';
import { summarizeCaseRecord } from '@attest/core';
import { dashboardHtml } from '@attest/web/embedded';

import { resolveTypedOutputPath } from '../commands/shared/output-path.js';
import { publishOutputFile } from '../commands/shared/publish-output-file.js';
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

  const outputPath = yield* resolveTypedOutputPath(
    options.workingDirectory,
    options.outputPath ?? `attest-report-${runWithCases.run.id}.html`,
    { label: 'report', source: '--output-file' },
  );

  yield* publishOutputFile({
    contents: createDashboardHtml(dashboardHtml, { kind: 'snapshot', snapshot }),
    force: options.force,
    label: 'report',
    outputPath,
  });

  return {
    caseCount: cases.length,
    outputPath,
    runId: runWithCases.run.id,
    totalCaseCount: runWithCases.totalCaseCount,
    truncated: truncated,
  };
});

export { runReportCommand, type RunReportCommandOptions };
