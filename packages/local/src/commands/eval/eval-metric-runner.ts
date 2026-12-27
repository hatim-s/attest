import { MetricCleanupError, withRelease } from '../agent/adapter/metric-operation.js';
import { storyCorrectionSchema, type StoryCorrection } from '@attest/contracts';
import * as Effect from 'effect/Effect';
import * as Struct from 'effect/Struct';
/**
 * The local metric bridge. `attest metric test` and eval both dispatch metrics through it, so
 * every exec metric gets the same cwd containment, secret handling and redaction.
 *
 * ```text
 * metric test ──┐                     ┌─ assertion ─▶ runtime evaluateMetrics
 *               ├─▶ evaluateMetricResource
 * eval case ────┘   (eval also runs   └─ exec: openMetricDirectory (per-segment check + descriptor)
 *                    judge and HTTP          ─▶ resolveMetricEnvironment (secrets)
 *                    metrics here)           ─▶ assertMetricDirectoryIdentity (recheck at spawn)
 *                                            ─▶ runtime evaluateMetrics (spawn in cwd)
 *
 * evaluation + metric secrets ─▶ caller redacts with agent and field-hidden secrets ─▶ stored
 * ```
 */
import { readUntrustedJsonPointer, stripStruct } from '@attest/contracts';
import { lstat, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import {
  parseWithSchemaSync,
  parseWithSchema,
  AGENT_PROTOCOL,
  AGENT_RESOURCE_SCHEMA_ID,
  type AgentRequest,
  type JsonValue,
  type MetricDefinition,
  type MetricRequest,
  type MetricResource,
} from '@attest/contracts';
import { type CacheStore, type StoredMetricEvaluation } from '@attest/core';
import type { HttpAgentResource } from '@attest/executor';
import {
  AgentInvocationError,
  redactSecretJson,
  type CaseEnvironment,
} from '@attest/executor/invoke';
import { loadExecutorAdapters } from '../../internal/executor-adapters.js';
import {
  buildMetricRequest,
  type CaseExecution,
  caseExecutionToMetricContext,
  createEnvironmentMetricTransport,
  createTanstackJudgeClient,
  evaluateMetrics,
  metricError,
  skippedNoOutput,
  type JudgeCache,
  judgeOutcomeSchema,
  type MetricContext,
} from '@attest/runtime';
import * as Schema from 'effect/Schema';

import { assertSafeEnvironment } from '../shared/process-credentials.js';
import { LocalError } from '../../errors/index.js';
import { anchoredCall, openAnchored, type AnchoredEntry } from '../../internal/open-anchored.js';
import { resolveContainedPath } from '../../project/project-path.js';
import { redactJudgeRecord, redactMetricEvaluation } from '../agent/adapter/evidence-redaction.js';
import { resolveHttpSecrets, resolveProcessEnvironment } from '../agent/adapter/metric-secrets.js';
import { providerCredentials } from '../agent/adapter/provider-credentials.js';
import type { ResolvedEvalCaseInput } from './eval-resolver.js';
import { evaluateInLanes } from './metric-lanes.js';

/**
 * Adapts the shared SQLite response cache to the judge metric cache contract. The judge prompt
 * still quotes values that only have a sensitive name, so each entry is redacted before it is written.
 */
const createJudgeCache = (cacheStore: CacheStore, secrets: readonly string[]): JudgeCache => ({
  get: (key) =>
    Effect.gen(function* () {
      const entry = yield* cacheStore.get('judge', key);

      if (entry === undefined) return undefined;
      const parsed = parseWithSchema(judgeOutcomeSchema, entry);

      // The cache only saves provider calls, so an entry it cannot read costs one more call.
      return parsed.ok ? parsed.value : undefined;
    }),
  set: (key, entry) =>
    Effect.gen(function* () {
      return yield* cacheStore.put('judge', key, redactJudgeRecord(toJson(entry), secrets));
    }),
});

/** Copies a value that Attest built itself into JSON, without the fields that are not set. */
const toJson = (value: MetricRequest | Parameters<JudgeCache['set']>[1]): JsonValue =>
  parseWithSchemaSync(Schema.Json, JSON.parse(JSON.stringify(value)));

type ExecMetricDefinition = Extract<MetricResource['definition'], { kind: 'exec' }>;

type HttpMetricDefinition = Extract<MetricResource['definition'], { kind: 'http' }>;

/** A metric evaluation before redaction, with the secret values its evidence may contain. */
type MetricRun = { evaluation: StoredMetricEvaluation; secrets: readonly string[] };

const httpMetricResultSchema = stripStruct({
  score: Schema.Finite,
  pass: Schema.Boolean,
  rationale: Schema.optional(Schema.String),
  details: Schema.optional(Schema.Json),
});

/** Runs one runtime metric definition and returns its single evaluation. */
const evaluateOne = (
  definition: MetricDefinition,
  context: MetricContext,
  options: Parameters<typeof evaluateMetrics>[2],
): Effect.Effect<StoredMetricEvaluation, Error> =>
  Effect.gen(function* () {
    const [evaluation] = yield* evaluateMetrics([definition], context, options);

    if (evaluation === undefined) {
      return yield* Effect.fail(
        new LocalError('metric_infrastructure_failed', 'The metric engine returned no evaluation.'),
      );
    }

    return evaluation;
  });

const unsafeMetricDirectory = (path: string, cause?: unknown): LocalError =>
  new LocalError('project_invalid', 'Metric cwd is not a safe project directory.', {
    file: path,
    hint: 'Use a real project-contained directory without a symlink escape.',
    cause,
  });

/**
 * Opens an exec metric cwd after the per-segment symlink check worker directories use, keeping a
 * descriptor so its identity can be rechecked at spawn. The schema accepts `.`, `./x` and
 * trailing slashes, so the path is normalized lexically first; it already forbids `..`.
 */
const openMetricDirectory = (
  projectRoot: string,
  cwd: string | undefined,
): Effect.Effect<AnchoredEntry, Error> =>
  Effect.gen(function* () {
    const projectPath = relative(projectRoot, resolve(projectRoot, cwd ?? '.'));
    const root = yield* anchoredCall('realpath', projectRoot, () => realpath(projectRoot));

    const path =
      projectPath === ''
        ? root
        : yield* resolveContainedPath(projectRoot, projectPath, {
            expect: 'directory',
            problem: () => unsafeMetricDirectory(projectPath),
          });

    return yield* openAnchored(path, { kind: 'directory', root }).pipe(
      Effect.mapError((error) => unsafeMetricDirectory(cwd ?? '.', error)),
    );
  });

/**
 * Secret resolution awaits between opening the cwd and spawning, so a swapped pathname could
 * redirect the spawn. Rechecks the pathname against the retained descriptor just before spawn.
 */
const assertMetricDirectoryIdentity = (
  directory: AnchoredEntry,
  cwd: string | undefined,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const current = yield* anchoredCall('lstat', directory.path, () =>
      lstat(directory.path, { bigint: true }),
    ).pipe(Effect.mapError((error) => unsafeMetricDirectory(cwd ?? '.', error)));

    if (
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      current.dev !== directory.identity.dev ||
      current.ino !== directory.identity.ino
    ) {
      return yield* Effect.fail(unsafeMetricDirectory(cwd ?? '.'));
    }
  });

/**
 * Reports a metric whose variable or secret file is missing as an error of that metric, the way a
 * judge without its key is reported. The other metrics of the case still count.
 */
const reportMissingCredentials =
  (name: string) =>
  <E extends Error>(operation: Effect.Effect<MetricRun, E>): Effect.Effect<MetricRun, E> =>
    Effect.catchIf(
      operation,
      (error) => error instanceof AgentInvocationError && error.code === 'missing_credentials',
      ({ message }) =>
        Effect.succeed({
          evaluation: metricError(
            { name, type: 'exec' },
            { code: 'missing_credentials', message },
            0,
          ),
          secrets: [],
        }),
    );

/**
 * Resolves an exec metric's environment. A metric file can be edited after it was added, so a secret
 * saved as plain text is refused here again.
 */
const resolveMetricEnvironment = Effect.fn('resolveMetricEnvironment')(function* (
  definition: ExecMetricDefinition,
  projectRoot: string,
) {
  yield* assertSafeEnvironment(definition.env, '/metric/definition/env');

  return yield* resolveProcessEnvironment(definition.env, projectRoot);
});

type EvaluateMetricResourceOptions = {
  context: MetricContext;
  definition: Extract<MetricResource['definition'], { kind: 'assertion' | 'exec' }>;
  /** Runs exec metrics inside this case environment instead of on the host. */
  environment?: CaseEnvironment;
  id: string;
  projectRoot: string;
  /** Values of the case to hide in stderr, beside the metric's own secrets. */
  secrets?: readonly string[];
  signal?: AbortSignal;
};

/**
 * Runs one assertion or exec metric for both `attest metric test` and eval, so the definition
 * mapping, exec cwd containment, the identity recheck and the secret environment follow one rule.
 * The caller redacts the returned evidence.
 */
const evaluateMetricResource = ({
  context,
  definition,
  environment,
  id,
  projectRoot,
  secrets: caseSecrets = [],
  signal,
}: EvaluateMetricResourceOptions): Effect.Effect<MetricRun, Error> =>
  Effect.gen(function* () {
    if (definition.kind === 'assertion') {
      const evaluation = yield* evaluateOne(
        { name: id, type: 'assertion', assert: [...definition.assertions] },
        context,
        { signal },
      );

      return { evaluation, secrets: [] };
    }

    if (environment !== undefined) {
      // The command runs in the sandbox workspace, so the host cwd and base environment stay
      // behind; only the metric's own secret variables are forwarded.
      const { variables, secrets } = yield* resolveMetricEnvironment(definition, projectRoot);

      const evaluation = yield* evaluateOne(
        { name: id, type: 'exec', command: [...definition.argv] },
        context,
        {
          exec: {
            commandTransport: createEnvironmentMetricTransport(environment),
            env: variables,
            secrets: [...caseSecrets, ...secrets],
            timeoutMs: definition.timeout_ms,
          },
          signal,
        },
      );

      return { evaluation, secrets };
    }

    // Keep acquisition and release ownership in one masked region. A pending interruption must
    // reach the metric body only after the descriptor has an owner that will close it.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const directory = yield* openMetricDirectory(projectRoot, definition.cwd);

        return yield* withRelease(
          restore(
            Effect.gen(function* () {
              const { env, secrets } = yield* resolveMetricEnvironment(definition, projectRoot);
              yield* assertMetricDirectoryIdentity(directory, definition.cwd);

              const evaluation = yield* evaluateOne(
                { name: id, type: 'exec', command: [...definition.argv] },
                context,
                {
                  exec: {
                    cwd: directory.path,
                    env,
                    secrets: [...caseSecrets, ...secrets],
                    timeoutMs: definition.timeout_ms,
                  },
                  signal,
                },
              );

              return { evaluation, secrets };
            }),
          ),
          anchoredCall('close', directory.path, () => directory.handle.close()),
        ).pipe(
          // Cleanup failures cross the caller boundary as evidence. Keep the scored result and
          // full cleanup Cause, but neither its plaintext metric secrets nor unredacted output.
          Effect.catchTag('LocalMetricCleanupError', (error) =>
            Effect.fail(
              new MetricCleanupError(
                {
                  evaluation: redactMetricEvaluation(
                    error.completed.evaluation,
                    error.completed.secrets,
                  ),
                  secrets: [],
                },
                error.cleanupCause,
              ),
            ),
          ),
        );
      }),
    );
  }).pipe(reportMissingCredentials(id));

/**
 * Converts a HTTP metric response mapping into the existing metric result evidence shape.
 * Runtime's StoredMetricEvaluation has no HTTP kind, so an HTTP metric reports like an exec
 * metric: both return a score and pass result from outside the process.
 */
const extractHttpMetricResult = (
  metricId: string,
  definition: HttpMetricDefinition,
  output: JsonValue | undefined,
  durationMs: number,
): StoredMetricEvaluation => {
  const read = (pointer: string | undefined) =>
    pointer === undefined ? undefined : readUntrustedJsonPointer(output, pointer);

  const pointer = definition.extraction.corrections_pointer;

  const corrections =
    pointer === undefined
      ? undefined
      : parseWithSchema(Schema.Array(storyCorrectionSchema), read(pointer));

  if (corrections?.ok === false) {
    return {
      metricName: metricId,
      kind: 'exec',
      status: 'error',
      error: {
        kind: 'exec_malformed_output',
        message: 'HTTP metric corrections_pointer did not select a valid corrections array.',
      },
      durationMs,
    };
  }

  const result = parseWithSchema(httpMetricResultSchema, {
    score: read(definition.extraction.score_pointer),
    pass: read(definition.extraction.pass_pointer),
    rationale: read(definition.extraction.rationale_pointer),
    details: read(definition.extraction.details_pointer),
  });

  if (!result.ok) {
    return {
      metricName: metricId,
      kind: 'exec',
      status: 'error',
      error: {
        kind: 'exec_malformed_output',
        message: 'HTTP metric extraction did not produce a finite score and boolean pass result.',
      },
      durationMs,
    };
  }

  return {
    metricName: metricId,
    kind: 'exec',
    status: 'evaluated',
    durationMs,
    ...result.value,
    corrections: corrections?.value,
  };
};

type EvaluateHttpMetricOptions = {
  context: MetricContext;
  metric: Pick<MetricResource, 'id' | 'name'> & { definition: HttpMetricDefinition };
  projectRoot: string;
  request: AgentRequest;
  signal: AbortSignal;
};

/** Executes one mapped HTTP metric through the hardened existing HTTP agent adapter. */
const evaluateHttpMetric = ({
  context,
  metric,
  projectRoot,
  request,
  signal,
}: EvaluateHttpMetricOptions): Effect.Effect<MetricRun, Error> =>
  Effect.gen(function* () {
    const { definition } = metric;

    if (context.execution.outcome !== 'completed')
      return {
        evaluation: skippedNoOutput({ name: metric.id, type: 'exec' }, context.execution),
        secrets: [],
      };

    // The body is the same metric request command metrics get.
    const metricRequest = toJson(
      buildMetricRequest({ caseDefinition: context.caseDefinition, execution: context.execution }),
    );

    const agent: HttpAgentResource = {
      schema: AGENT_RESOURCE_SCHEMA_ID,
      id: metric.id,
      name: metric.name,
      retry: definition.retry,
      timeouts:
        definition.timeout_ms === undefined ? undefined : { attempt_ms: definition.timeout_ms },
      transport: {
        kind: 'http',
        lifecycle: 'external',
        response_mode: 'mapped',
        request: {
          ...definition.request,
          // With no authored mapping, send the native metric envelope as the JSON body.
          body: definition.request.body ?? '{{input}}',
        },
        extraction: { result_pointer: '' },
      },
    };

    const { headers, query, secrets } = yield* resolveHttpSecrets(definition.request, projectRoot);
    const { invokeMappedHttpAgent } = yield* loadExecutorAdapters;
    const startedAt = performance.now();

    const invocation = yield* invokeMappedHttpAgent(
      agent,
      { ...request, input: metricRequest },
      { headers, query, secrets, signal },
    );

    const durationMs = performance.now() - startedAt;

    if (invocation.status === 'invocation_error') {
      const evaluation: StoredMetricEvaluation = {
        metricName: metric.id,
        kind: 'exec',
        status: 'error',
        error: {
          kind: invocation.error.code === 'timeout' ? 'exec_timeout' : 'http_request_failed',
          message: invocation.error.message,
        },
        durationMs,
      };

      return { evaluation, secrets };
    }

    const response = invocation.report?.ok === true ? invocation.report.value : undefined;

    const evaluation = extractHttpMetricResult(
      metric.id,
      definition,
      response !== undefined && 'output' in response ? response.output : undefined,
      durationMs,
    );

    return { evaluation, secrets };
  }).pipe(reportMissingCredentials(metric.id));

const applyAttachedThreshold = (
  evaluation: StoredMetricEvaluation,
  threshold: number | undefined,
): StoredMetricEvaluation =>
  threshold === undefined || evaluation.status === 'error'
    ? evaluation
    : {
        ...evaluation,
        pass: evaluation.score >= threshold,
      };

type EvaluateCaseMetricsOptions = {
  /** Values bound to anything in the run. They are replaced in what a judge sends to its provider. */
  boundSecrets: readonly string[];
  /** The case environment exec metrics run in when the run sets `execution.metric_sandbox`. */
  environment?: CaseEnvironment;
  /** The unredacted case execution. It is scored and never returned. */
  original: CaseExecution;
  payload: ResolvedEvalCaseInput;
  runId: string;
  /**
   * Values the case evidence must not show: the secrets of the run plus values hidden by
   * field-name redaction. Metric evidence and judge cache entries are redacted with them and each metric's
   * own secrets.
   */
  secrets: readonly string[];
  signal: AbortSignal;
};

/** Creates the per-run metric bridge from resources to existing assertion/exec/judge engines. */
const createEvalMetricEvaluator = (projectRoot: string, cacheStore: CacheStore) => {
  let judgeClient: ReturnType<typeof createTanstackJudgeClient> | undefined;
  const judgeCaches = new Map<string, JudgeCache>();

  /**
   * Creates the run's judge client on first use. The check and assignment run synchronously with
   * no yield between them, so concurrent judge metrics cannot create a second client.
   */
  const judgeClientFor = () => (judgeClient ??= createTanstackJudgeClient());

  /**
   * Runtime coalesces concurrent identical judge calls per cache object, so every case with the
   * same redaction scope shares one adapter for the whole run.
   */
  const judgeCacheFor = (secrets: readonly string[]): JudgeCache => {
    const scope = JSON.stringify([...new Set(secrets)].sort());
    const existing = judgeCaches.get(scope);

    if (existing !== undefined) return existing;
    const created = createJudgeCache(cacheStore, secrets);
    judgeCaches.set(scope, created);

    return created;
  };

  /**
   * Evaluates attached metrics and returns them in authored order, each with its own runtime
   * policy. Judge and HTTP metrics overlap; exec and assertion metrics run one at a time in
   * authored order (see `evaluateInLanes`). Assertion, exec and HTTP metrics see the original
   * output. A judge sees it without the bound values. All returned evidence is redacted.
   */
  const evaluate = ({
    boundSecrets,
    environment,
    original,
    payload,
    runId,
    secrets: agentSecrets,
    signal,
  }: EvaluateCaseMetricsOptions): Effect.Effect<
    {
      metrics: StoredMetricEvaluation[];
      corrections: StoryCorrection[];
    },
    Error
  > =>
    Effect.gen(function* () {
      const context = caseExecutionToMetricContext(payload.case, original);
      const execution = context.execution;

      if (execution.outcome !== 'completed')
        return {
          metrics: payload.metrics.map(({ metric }) =>
            skippedNoOutput(
              {
                name: metric.id,
                type: metric.definition.kind === 'http' ? 'exec' : metric.definition.kind,
              },
              execution,
            ),
          ),
          corrections: [],
        };

      let request: AgentRequest = {
        protocol: AGENT_PROTOCOL,
        run_id: runId,
        case_id: payload.case_id,
        input: payload.case.input,
      };

      if (payload.case.params !== undefined) {
        request = { ...request, params: payload.case.params };
      }

      /** Runs one attached metric and redacts its evidence. */
      const evaluateAttached = (
        resolvedMetric: ResolvedEvalCaseInput['metrics'][number],
      ): Effect.Effect<MetricRun, Error> =>
        Effect.gen(function* () {
          const { metric, threshold } = resolvedMetric;
          const { definition } = metric;
          let run: MetricRun;

          if (definition.kind === 'http') {
            run = yield* evaluateHttpMetric({
              context,
              metric: { ...metric, definition },
              projectRoot,
              request,
              signal,
            });
          } else if (definition.kind === 'judge') {
            const credentials = providerCredentials();

            const evaluation = yield* evaluateOne(
              {
                name: metric.id,
                type: 'judge',
                model: definition.model,
                rubric: definition.rubric,
                threshold: threshold ?? definition.threshold,
              },
              context,
              {
                cache: judgeCacheFor([...agentSecrets, ...credentials]),
                judgeClient: judgeClientFor(),
                redactPrompt: (value) => redactSecretJson(value, boundSecrets),
                signal,
              },
            );

            run = { evaluation, secrets: credentials };
          } else {
            run = yield* evaluateMetricResource({
              context,
              definition,
              environment,
              id: metric.id,
              projectRoot,
              secrets: agentSecrets,
              signal,
            });
          }

          return { ...run, evaluation: applyAttachedThreshold(run.evaluation, threshold) };
        });

      const evaluated = yield* evaluateInLanes(payload.metrics, evaluateAttached);

      const secrets = [...new Set([...agentSecrets, ...evaluated.flatMap((run) => run.secrets)])];

      return {
        metrics: evaluated.map(({ evaluation }) => {
          const redacted = redactMetricEvaluation(evaluation, secrets);

          return original.request?.story === undefined && redacted.status === 'evaluated'
            ? Struct.omit(redacted, ['corrections'])
            : redacted;
        }),
        corrections: evaluated.flatMap(({ evaluation }) =>
          evaluation.status === 'evaluated' ? (evaluation.corrections ?? []) : [],
        ),
      };
    });

  return { evaluate };
};

export { createEvalMetricEvaluator, evaluateMetricResource };
