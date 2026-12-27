export {
  BUNDLE_SCHEMA_ID,
  createBundle,
  createContentHasher,
  parseBundleLine,
  verifyBundleLines,
  type BundleLine,
  type BundleManifest,
} from './bundle-format.js';

export {
  computeCaseVerdict,
  isMetricError,
  projectDiffMetrics,
  summarizeCaseRecord,
  summarizeVerdicts,
  toDiffCase,
  type CaseVerdictEvidence,
  type MetricVerdictEvidence,
} from './case-summary.js';

export {
  caseReason,
  failedCheckReasons,
  metricStderr,
  type CaseReasonEvidence,
} from './case-reason.js';

export { formatScore } from '../records/format-score.js';

export { caseInputExcerpt } from './case-input.js';

export { createMetricNamer, type MetricName } from './metric-names.js';

export {
  askedCorrections,
  correctionRoute,
  quotedTurn,
  storyStop,
  type AskedCorrection,
} from '../records/story-flow.js';

export { toFailingCaseList, toMetricOutcomes, toSampledCaseList } from './case-lists.js';

export { type CacheKind, type CacheStore } from './cache.js';

export { canonicalStringify, contentHash } from '../internal/canonical-json.js';

export { parseRecord } from './internal/record-validation.js';

export { StoreError, type StoreErrorCode } from './store-error.js';

export { createSingleProjectCatalog } from './single-project-catalog.js';

export {
  type TasdiqStore,
  type CaseRecord,
  type CaseSummary,
  type CaseVerdict,
  type DiffCase,
  type RunMetadata,
  type ProjectCatalog,
  type ProjectRecord,
  type RunControl,
  type RunIdentity,
  type RunRecord,
  type RunStatus,
  type RunSummary,
  type RunCoverage,
  type RunSource,
  type RunStore,
  type StoredCaseExecution,
  type StoredMetricEvaluation,
  type StoredAttempt,
} from './types.js';

export {
  caseRecordSchema,
  diffCaseSchema,
  recordedCaseDiagnosticsSchema,
  runRecordSchema,
  storedCaseExecutionSchema,
  storedStoryTurnSchema,
  storedMetricEvaluationSchema,
  type StoredStoryTurn,
} from './internal/record-schema.js';

export {
  pageQuerySchema,
  parsePageLimit,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  type PageQuery,
  type RunPage,
  type CaseSummaryPage,
} from '../records/page-schemas.js';

export { deriveSelectedCases, plannedCaseSelection, plannedSuiteCases } from './planned-cases.js';

export {
  sliceTotalsSchema,
  evalSliceSchema,
  evalSummarySchema,
  evalPageSchema,
  projectRunOverviewSchema,
  evalRunPageSchema,
  caseHistoryPageSchema,
  evalCaseWindowSchema,
  activitySchema,
  type SliceTotals,
  type EvalSlice,
  type EvalPage,
  type EvalSummary,
  type ProjectRunOverview,
  type EvalRunPage,
  type CaseHistoryPage,
  type EvalCaseWindow,
  type Activity,
} from '../records/dashboard-schemas.js';

export {
  readRecordedEvalRun,
  readStoryTurnReceipts,
  rememberAlphaStoryReceipts,
} from './internal/recorded-alpha-runs.js';
