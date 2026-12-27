import * as Effect from 'effect/Effect';
import * as Stream from 'effect/Stream';
import * as Exit from 'effect/Exit';
import * as Cause from 'effect/Cause';
import {
  parseWithSchemaSync,
  parseWithSchema,
  CLI_EVENT_SCHEMA_ID,
  evalEventSchema,
  evalEventStreamSchema,
  evalFinalResultDataSchema,
  type EvalEvent,
  type EvalEventStream,
} from '@attest/contracts';
import { classifyForeignFailure } from '@attest/local';

import {
  AttestCliError,
  serializeCliError,
  type SerializedCliFailure,
} from '../../errors/cli-error.js';
import { createCliFailureResult } from '../../output/cli-protocol.js';
import type { CliIo } from '../shared/command-context.js';
import { toTerminalLine } from '../shared/terminal-text.js';
import { issueDiagnostics } from './eval-request.js';
import { withRunDetails } from './executed-run.js';

type EvalEventSource = AsyncIterable<EvalEvent> | Iterable<EvalEvent>;

type Clock = () => Date;

type CollectEvalEventsOptions = {
  /** Holds terminal events until application cleanup has settled; progress stays live. */
  deferTerminal?: (publish: (failure?: SerializedCliFailure) => void) => void;
  io: CliIo;
  now: Clock;
  onRunStarted?: (runId: string) => void;
  progressWrittenByProducer?: boolean;
  /** Print each event as a JSONL line as soon as it arrives. */
  streamJsonl: boolean;
  /** Print human progress lines as events arrive. */
  watch: boolean;
};

/** Builds and validates one event line of the eval JSONL stream. */
const evalEvent = (
  sequence: number,
  event: EvalEvent['event'],
  data: EvalEvent['data'],
  now: Clock,
): EvalEvent =>
  parseWithSchemaSync(evalEventSchema, {
    schema: CLI_EVENT_SCHEMA_ID,
    sequence,
    time: now().toISOString(),
    event,
    data,
  });

const serializeEvalEvent = (event: EvalEvent): string => JSON.stringify(event);

/** Renders one live progress event as a plain line, or nothing for the final result. */
const renderHumanProgress = (event: EvalEvent): string | undefined => {
  switch (event.event) {
    case 'run_started':
      return `Run ${event.data.run_id} started: ${event.data.total_cases} cases, concurrency ${event.data.concurrency}.`;
    case 'case_started':
      return `[${event.data.configured_index + 1}] ${event.data.test_id}/${event.data.case_id} started.`;
    case 'case_completed': {
      const { configured_index, test_id, case_id, verdict, turn_receipts } = event.data;
      const summary = `[${configured_index + 1}] ${test_id}/${case_id} ${verdict}.`;

      if (turn_receipts === undefined) return summary;

      return [
        summary,
        ...turn_receipts.map(
          (turn) => `  Turn ${turn.turn_index} ${turn.verdict}  ${toTerminalLine(turn.path)}`,
        ),
      ].join('\n');
    }

    case 'run_completed':
      return `Run ${event.data.run_id} ${event.data.status}: ${event.data.summary.passed_cases} passed, ${event.data.summary.failed_cases} failed, ${event.data.summary.error_cases} errors.`;
    case 'result':
      return undefined;
  }
};

/**
 * Finishes a JSONL stream whose source failed after it started. Lines already printed stay
 * valid: open cases complete as errors, then one failed run completion and one result follow.
 */
const recoverFailedJsonlStream = (
  events: readonly EvalEvent[],
  cause: unknown,
  now: Clock,
): EvalEventStream => {
  const alreadyComplete = parseWithSchema(evalEventStreamSchema, events);

  const final = alreadyComplete.ok ? alreadyComplete.value.at(-1) : undefined;

  // The producer can fail after yielding a success. Keep an earlier reported failure primary.
  if (alreadyComplete.ok && final?.event === 'result' && !final.data.result.ok)
    return alreadyComplete.value;
  const started = events[0];

  if (started?.event !== 'run_started') throw cause;

  // The collector holds back terminal events, so they can be replaced after a failure.
  const recovered: EvalEvent[] = events.filter(
    (event) => event.event !== 'run_completed' && event.event !== 'result',
  );

  const openCases = new Map<string, Extract<EvalEvent, { event: 'case_started' }>['data']>();
  const completed = alreadyComplete.ok ? alreadyComplete.value.at(-2) : undefined;

  const summary = {
    // Counts only emitted case completions; the selection size stays on run_started.
    total_cases: 0,
    passed_cases: 0,
    failed_cases: 0,
    error_cases: 0,
    metric_error_count:
      completed?.event === 'run_completed' ? completed.data.summary.metric_error_count : 0,
  };

  for (const event of recovered) {
    if (event.event === 'case_started') {
      openCases.set(`${event.data.test_id}\u0000${event.data.case_id}`, event.data);
    } else if (event.event === 'case_completed') {
      openCases.delete(`${event.data.test_id}\u0000${event.data.case_id}`);

      if (event.data.recorded === false) continue;
      summary.total_cases += 1;

      if (event.data.verdict === 'pass') summary.passed_cases += 1;
      else if (event.data.verdict === 'fail') summary.failed_cases += 1;
      else summary.error_cases += 1;
    }
  }

  let completionIndex = recovered.filter((event) => event.event === 'case_completed').length;

  for (const openCase of openCases.values()) {
    const data = {
      ...openCase,
      completion_index: completionIndex++,
      outcome: 'invocation_error',
      verdict: 'error',
      reason: 'run_failed: The eval stopped before this case finished.',
    };

    recovered.push(evalEvent(recovered.length, 'case_completed', data, now));
    summary.total_cases += 1;
    summary.error_cases += 1;
  }

  const completion: Extract<EvalEvent, { event: 'run_completed' }>['data'] = {
    run_id: started.data.run_id,
    status: 'failed',
    summary,
  };

  recovered.push(evalEvent(recovered.length, 'run_completed', completion, now));

  const failure = withRunDetails(
    serializeCliError(
      new AttestCliError('run_failed', 'Eval event source failed after orchestration started.', {
        cause: cause,
      }),
    ),
    recovered,
  );

  const result = parseWithSchemaSync(evalFinalResultDataSchema, {
    exit_code: failure.exitCode,
    result: createCliFailureResult('eval.run', failure.error),
  });

  recovered.push(evalEvent(recovered.length, 'result', result, now));

  return parseWithSchemaSync(evalEventStreamSchema, recovered);
};

/**
 * Reads the whole event stream, checking contiguous sequence numbers, and prints JSONL lines or
 * human progress while it runs. `run_completed` is printed only together with the result, so a
 * source failure can still replace it.
 */
const collectEvalEvents = (source: EvalEventSource, options: CollectEvalEventsOptions) =>
  Effect.gen(function* () {
    const events: EvalEvent[] = [];
    let printed = 0;

    const print = (event: EvalEvent): void => {
      options.io.output(serializeEvalEvent(event));
      printed += 1;
    };

    const complete = (terminal: readonly EvalEvent[]): void => {
      const publish = (failure?: SerializedCliFailure): void => {
        for (const event of terminal) {
          const settled =
            failure === undefined
              ? event
              : event.event === 'run_completed'
                ? { ...event, data: { ...event.data, status: 'failed' } }
                : event.event === 'result'
                  ? {
                      ...event,
                      data: {
                        exit_code: failure.exitCode,
                        result: createCliFailureResult('eval.run', failure.error),
                      },
                    }
                  : event;

          if (options.streamJsonl) options.io.output(JSON.stringify(settled));

          if (options.watch && failure === undefined) {
            const rendered = renderHumanProgress(event);

            if (rendered !== undefined) options.io.output(rendered);
          }
        }
      };

      if (options.deferTerminal !== undefined) options.deferTerminal(publish);
      else publish();
    };

    const collected = yield* Effect.exit(
      Effect.gen(function* () {
        const stream =
          Symbol.asyncIterator in source
            ? Stream.fromAsyncIterable(source, classifyForeignFailure)
            : Stream.fromIterable(source);

        yield* Stream.runForEach(stream, (value) =>
          Effect.gen(function* () {
            const event = parseWithSchemaSync(evalEventSchema, value);

            if (event.sequence !== events.length) {
              return yield* Effect.fail(
                new AttestCliError('run_failed', 'Eval event sequence is not deterministic.', {
                  path: `/events/${events.length}/sequence`,
                  hint: `Expected sequence ${events.length}; the dispatcher must emit contiguous zero-based events.`,
                }),
              );
            }

            events.push(event);

            if (event.event === 'run_started') options.onRunStarted?.(event.data.run_id);

            if (
              options.streamJsonl &&
              event.event !== 'run_completed' &&
              event.event !== 'result'
            ) {
              if (options.progressWrittenByProducer) printed += 1;
              else print(event);
            }

            if (
              options.watch &&
              !options.progressWrittenByProducer &&
              event.event !== 'run_completed' &&
              event.event !== 'result'
            ) {
              const rendered = renderHumanProgress(event);

              if (rendered !== undefined) options.io.output(rendered);
            }
          }),
        );

        const parsed = parseWithSchema(evalEventStreamSchema, events);

        if (!parsed.ok) {
          return yield* Effect.fail(
            new AttestCliError('run_failed', 'Eval event stream is out of order or incomplete.', {
              hint: 'Repair dispatcher event ordering and terminal result metadata.',
              details: { diagnostics: issueDiagnostics(parsed.error.issues) },
            }),
          );
        }

        complete(
          parsed.value.filter(
            (event) => event.event === 'run_completed' || event.event === 'result',
          ),
        );

        return parsed.value;
      }),
    );

    if (Exit.isSuccess(collected)) return collected.value;

    if (Cause.hasInterrupts(collected.cause)) return yield* Effect.failCause(collected.cause);
    const error = Cause.squash(collected.cause);

    if (!options.streamJsonl || events.length === 0)
      return yield* Effect.failCause(collected.cause);
    const recovered = recoverFailedJsonlStream(events, error, options.now);
    const remaining = recovered.slice(printed);
    remaining
      .filter((event) => event.event !== 'run_completed' && event.event !== 'result')
      .forEach(print);
    complete(
      remaining.filter((event) => event.event === 'run_completed' || event.event === 'result'),
    );

    return recovered;
  });

export { collectEvalEvents, evalEvent, renderHumanProgress, serializeEvalEvent };
