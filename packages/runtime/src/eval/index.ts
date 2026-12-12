export { executeResolvedEvalPlan } from './engine/index.js';

export { EvalCaseStageError } from './errors.js';

export { classifyCaseVerdict } from './normalization.js';

export { toStoredCaseExecution } from './store-recording.js';

export type {
  CaseExecution,
  CaseExecutionBase,
  EvalArtifactWriter,
  EvalBaselineAdapter,
  EvalCaseExecutionContext,
  EvalCaseRunner,
  EvalCaseRunnerResult,
  EvalExecutionResult,
  EvalHooks,
  EvalJUnitPayload,
  EvalPersistenceAdapter,
  EvalTerminalFailureFactory,
  ExecuteEvalOptions,
  ResolvedEvalCase,
  ResolvedEvalPlan,
} from './types.js';
