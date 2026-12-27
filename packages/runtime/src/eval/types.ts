import type { RunFailureReason } from '@attest/contracts';
import type * as Effect from 'effect/Effect';
import type {
  AgentRequest,
  AgentResponse,
  CaseOutcome,
  ContractWarning,
  EvalEvent,
  EvalFinalResultData,
  EvalRun,
  EvalRunFailureDetails,
  EvalRunSelectedCase,
  EvalRunSummary,
  InvocationErrorCode,
  TestCase,
  Trace,
  MetricOutcomes,
} from '@attest/contracts';
import type {
  CaseVerdict,
  RunDiff,
  RunStatus,
  StoredCaseExecution,
  StoredMetricEvaluation,
} from '@attest/core';
import type {
  AgentInvocationError,
  CaseEnvironment,
  CaseEnvironmentFactory,
  InvocationAttempt,
} from '@attest/executor';

/** Fields shared by every terminal case state; layout mirrors the store's persisted shape. */
type CaseExecutionBase = {
  caseId: string;
  suiteName: string;
  request: AgentRequest;
  /**
   * Transient full case document (including `expected`) so metrics can run
   * before persistence; the store adapter deliberately drops it.
   */
  caseDefinition: TestCase;
  /** Metric names resolved for this case (per-case override, else suite metrics). */
  expectedMetrics: string[];
  effectiveInputHash?: string;
  /** Every transport attempt including retries, preserved per the agent contract. */
  attempts: InvocationAttempt[];
  diagnostics: StoredCaseExecution['diagnostics'];
  warnings: ContractWarning[];
  startedAt: string;
  durationMs: number;
};

/**
 * Everything downstream consumers (metrics, store, reports) need about one
 * executed case, discriminated on `outcome` so completed cases provably carry
 * a response and failed ones provably carry the invocation error.
 */
type CaseExecution = Omit<CaseExecutionBase, 'request'> &
  (
    | { outcome: 'completed'; request: AgentRequest; response: AgentResponse; trace?: Trace }
    | {
        outcome: Exclude<CaseOutcome, 'completed'>;
        invocationError: AgentInvocationError;
        request: AgentRequest | null;
      }
  );

/** Terminal states a run can end in. */
type EvalRunStatus = Exclude<RunStatus, 'running'>;

/** Carries one resolver-owned case payload without coupling orchestration to project discovery. */
type ResolvedEvalCase<Payload = unknown> = EvalRunSelectedCase & {
  test_concurrency?: number;
  payload: Payload;
};

/** Defines the complete, already-resolved input accepted by the eval engine. */
type ResolvedEvalPlan<Payload = unknown> = {
  run: EvalRun;
  cases: readonly ResolvedEvalCase<Payload>[];
};

/** Provides the stable case-level projection consumed by events, JUnit, and result summaries. */
type NormalizedEvalCaseResult = {
  test_id: string;
  case_id: string;
  configured_index: number;
  completion_index: number;
  outcome: CaseExecution['outcome'];
  verdict: CaseVerdict;
  /** Why the call failed; absent when the agent replied. */
  error_code?: InvocationErrorCode;
  started_at: string;
  duration_ms: number;
  metric_results: readonly StoredMetricEvaluation[];
  /** The metric results as events and results print them. */
  metrics: MetricOutcomes;
  /** One short line of the stored input; absent when the case never got one. */
  input_excerpt?: string;
  /** Says in one line why the case did not pass; absent when it did. */
  reason?: string;
};

/**
 * Captures a catastrophic per-case adapter rejection without inventing runner evidence. The code is
 * the one the store persists, so a live reason reads like a stored one.
 */
type EvalCaseInfrastructureFailure = {
  code: Extract<InvocationErrorCode, 'cancelled' | 'case_runner_failed'>;
  message: string;
  /** What events and results may print. A foreign error's own text stays in `message`. */
  public_message: string;
};

/** Retains raw runner evidence for store binding alongside the normalized result projection. */
type EvalCaseRecord<Payload = unknown> =
  | {
      kind: 'executed';
      resolved_case: ResolvedEvalCase<Payload>;
      execution: CaseExecution;
      metrics: readonly StoredMetricEvaluation[];
      normalized: NormalizedEvalCaseResult;
    }
  | {
      kind: 'infrastructure_error';
      resolved_case: ResolvedEvalCase<Payload>;
      error: EvalCaseInfrastructureFailure;
      normalized: NormalizedEvalCaseResult;
    };

/** Runs one already-resolved case through the existing runner and metric result interfaces. */
type EvalCaseExecutionContext = {
  /** Identifies the stable worker directory or transient concurrency slot assigned to this case. */
  workerIndex: number;
  environment?: CaseEnvironment;
  afterAgent?(execution: CaseExecution): Effect.Effect<void, Error>;
  afterEvaluation?(
    execution: CaseExecution,
    metrics: readonly StoredMetricEvaluation[],
  ): Effect.Effect<void, Error>;
};

/** One case's evidence; lifecycle failures live in `execution.diagnostics.lifecycleError`. */
type EvalCaseRunnerResult = {
  execution: CaseExecution;
  metrics: readonly StoredMetricEvaluation[];
};

type EvalCaseRunner<Payload = unknown> = {
  beforeRun?(runId: string, signal: AbortSignal): Effect.Effect<void, Error>;
  executeCase(
    runId: string,
    resolvedCase: ResolvedEvalCase<Payload>,
    signal: AbortSignal,
    context: EvalCaseExecutionContext,
  ): Effect.Effect<EvalCaseRunnerResult, Error>;
  cleanup?(runId: string): Effect.Effect<void, Error>;
  afterRun?(
    runId: string,
    status: EvalRunStatus,
    summary: EvalRunSummary,
  ): Effect.Effect<void, Error>;
};

type EvalRunHookContext = {
  run: Readonly<EvalRun>;
  signal: AbortSignal;
};

type EvalCaseHookContext<Payload> = EvalRunHookContext & {
  resolvedCase: ResolvedEvalCase<Payload>;
  workerIndex: number;
  environment?: CaseEnvironment;
};

type EvalHookContexts<Payload> = {
  before_run: EvalRunHookContext;
  before_case: EvalCaseHookContext<Payload>;
  after_agent: EvalCaseHookContext<Payload> & { execution: CaseExecution };
  after_evaluation: EvalCaseHookContext<Payload> & {
    execution: CaseExecution;
    metrics: readonly StoredMetricEvaluation[];
  };
  after_case: EvalCaseHookContext<Payload> & { result?: EvalCaseRunnerResult; error?: unknown };
  after_run: EvalRunHookContext & { status: EvalRunStatus; summary: EvalRunSummary };
};

/** One set of awaited lifecycle callbacks; runs execute every hook set in order at each stage. */
type EvalHooks<Payload = unknown> = {
  [Stage in keyof EvalHookContexts<Payload>]?: (
    context: EvalHookContexts<Payload>[Stage],
  ) => Effect.Effect<void, Error>;
};

/**
 * Defines the narrow persistence seam integration can bind to the existing RunStore mappings.
 * The engine never opens a database or imports the old configuration model directly.
 */
type EvalPersistenceAdapter<Payload = unknown> = {
  createRun(run: Readonly<EvalRun>): Effect.Effect<void, Error>;
  recordCase(runId: string, record: EvalCaseRecord<Payload>): Effect.Effect<void, Error>;
  finalizeRun(
    runId: string,
    status: EvalRunStatus,
    summary: EvalRunSummary,
    reason?: RunFailureReason,
  ): Effect.Effect<void, Error>;
};

/** Computes a persisted comparison after the candidate cases have been recorded. */
type EvalBaselineAdapter = {
  diffRuns(input: { baselineRunId: string; candidateRunId: string }): Effect.Effect<RunDiff, Error>;
};

/** Carries deterministic JUnit bytes and their integrity hash to an atomic writer. */
type EvalJUnitPayload = {
  contents: string;
  byte_length: number;
  sha256: string;
};

/** Keeps filesystem publication outside the engine while requiring atomic replacement semantics. */
type EvalArtifactWriter = {
  writeJUnitAtomically(path: string, payload: EvalJUnitPayload): Effect.Effect<void, Error>;
};

type EvalTerminalErrorCode = 'cancelled' | 'output_write_failed' | 'run_failed';

/**
 * Builds a terminal eval failure from the caller's canonical public error catalog. A failure before
 * the run was created has no details. `retryable: false` replaces the catalog's answer for a run
 * that would fail the same way again.
 */
type EvalTerminalFailureFactory = (
  code: EvalTerminalErrorCode,
  message: string,
  details?: EvalRunFailureDetails,
  options?: { retryable?: false },
) => EvalFinalResultData;

/** Builds one case's environment; resolving `undefined` runs that case without one. */
type EvalCaseIsolation = (
  context: Parameters<CaseEnvironmentFactory>[0],
) => Effect.Effect<CaseEnvironment | undefined, Error>;

/** Injects deterministic time and optional event delivery without changing stored results. */
type ExecuteEvalOptions<Payload = unknown> = {
  hooks?: readonly EvalHooks<Payload>[];
  isolation?: EvalCaseIsolation;
  signal?: AbortSignal;
  now?: () => string;
  onEvent?: (event: EvalEvent) => Effect.Effect<void, Error>;
  baseline?: EvalBaselineAdapter;
  artifacts?: EvalArtifactWriter;
  terminalFailure?: EvalTerminalFailureFactory;
};

/** Returns all auditable outputs needed by the CLI adapter without performing CLI rendering. */
type EvalExecutionResult<Payload = unknown> = {
  run: Readonly<EvalRun>;
  status: EvalRunStatus;
  exit_code: EvalFinalResultData['exit_code'];
  summary: EvalRunSummary;
  cases: readonly EvalCaseRecord<Payload>[];
  events: readonly EvalEvent[];
  final_result: EvalFinalResultData;
  /** Allows the CLI to remove its live-run registry only after cleanup and durability are confirmed. */
  can_release_cancellation_ownership: boolean;
  baseline_diff?: RunDiff;
  junit?: EvalJUnitPayload;
};

export {
  type CaseExecution,
  type CaseExecutionBase,
  type EvalArtifactWriter,
  type EvalBaselineAdapter,
  type EvalCaseExecutionContext,
  type EvalCaseHookContext,
  type EvalCaseIsolation,
  type EvalCaseInfrastructureFailure,
  type EvalCaseRecord,
  type EvalCaseRunner,
  type EvalCaseRunnerResult,
  type EvalExecutionResult,
  type EvalHookContexts,
  type EvalHooks,
  type EvalJUnitPayload,
  type EvalPersistenceAdapter,
  type EvalRunHookContext,
  type EvalRunStatus,
  type EvalTerminalErrorCode,
  type EvalTerminalFailureFactory,
  type ExecuteEvalOptions,
  type NormalizedEvalCaseResult,
  type ResolvedEvalCase,
  type ResolvedEvalPlan,
};
