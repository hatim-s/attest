export {
  buildMetricRequest,
  caseExecutionToMetricContext,
  createEnvironmentMetricTransport,
  createTanstackJudgeClient,
  evaluateMetrics,
  judgeOutcomeSchema,
  MetricCleanupError,
  type CommandMetricTransport,
  type EvaluateMetricsOptions,
  type ExecMetricOptions,
  type JudgeCache,
  type JudgeClient,
  type JudgeOutcome,
  type MetricContext,
  type MetricTransportOptions,
  type MetricTransportOutcome,
  type TanstackJudgeClientOptions,
} from './metrics/index.js';

export {
  EvalCaseStageError,
  executeResolvedEvalPlan,
  classifyCaseVerdict,
  toStoredCaseExecution,
  type CaseExecution,
  type CaseExecutionBase,
  type EvalArtifactWriter,
  type EvalBaselineAdapter,
  type EvalCaseExecutionContext,
  type EvalCaseRunner,
  type EvalCaseRunnerResult,
  type EvalExecutionResult,
  type EvalHooks,
  type EvalJUnitPayload,
  type EvalPersistenceAdapter,
  type EvalTerminalFailureFactory,
  type ExecuteEvalOptions,
  type ResolvedEvalCase,
  type ResolvedEvalPlan,
} from './eval/index.js';

export { writeModelTurn } from './eval/model-turn-writer.js';

export { toSelectionResult } from './eval/normalization.js';

export { evaluatePassGates } from './eval/pass-gates.js';

export { metricError, skippedNoOutput } from './metrics/metric-evaluation.js';
