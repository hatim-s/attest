import type * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import { CLI_EVENT_SCHEMA_ID, type EvalEvent } from '@attest/contracts';
import { EvalEngineError } from '../errors.js';
import { observe } from '../lifecycle.js';
import type { ExecuteEvalOptions } from '../types.js';

const MAXIMUM_EVENTS = 100_003;

const MAXIMUM_EVENT_BYTES = 16 * 1024;

type EvalEventBody = EvalEvent extends infer Event
  ? Event extends EvalEvent
    ? Omit<Event, 'schema' | 'sequence' | 'time'>
    : never
  : never;

type EventCollector = {
  events: EvalEvent[];
  emit: (event: EvalEventBody) => Effect.Effect<void, Error>;
};

/** Collects bounded events and joins delivery once, stopping delivery after its first failure. */
const createEventCollector = (
  now: () => string,
  onEvent: ExecuteEvalOptions['onEvent'],
  onDeliveryFailure?: (cause: Cause.Cause<Error>) => void,
): EventCollector => {
  const events: EvalEvent[] = [];
  let deliveryFailed = false;

  const emit = (event: EvalEventBody) =>
    Effect.gen(function* () {
      if (events.length >= MAXIMUM_EVENTS)
        return yield* new EvalEngineError({ reason: 'event_count_cap' });

      let completeEvent: EvalEvent = {
        ...event,
        schema: CLI_EVENT_SCHEMA_ID,
        sequence: events.length,
        time: now(),
      };

      // Very long stories can exceed the stream limit. The full index remains in show run. The
      // reason goes last, because it is short and says what the reader needs most.
      for (const field of ['turn_receipts', 'metrics', 'reason'] as const) {
        if (
          completeEvent.event === 'case_completed' &&
          Buffer.byteLength(JSON.stringify(completeEvent), 'utf8') > MAXIMUM_EVENT_BYTES
        )
          completeEvent = { ...completeEvent, data: { ...completeEvent.data, [field]: undefined } };
      }

      if (Buffer.byteLength(JSON.stringify(completeEvent), 'utf8') > MAXIMUM_EVENT_BYTES)
        return yield* new EvalEngineError({ reason: 'event_byte_cap' });
      events.push(completeEvent);

      if (onEvent === undefined || deliveryFailed) return;
      const exit = yield* observe(() => onEvent(completeEvent));

      if (Exit.isFailure(exit)) {
        deliveryFailed = true;
        onDeliveryFailure?.(exit.cause);
      }
    });

  return { events, emit };
};

export { createEventCollector, MAXIMUM_EVENTS, type EventCollector };
