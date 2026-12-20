import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import { expect, test } from 'vitest';

import {
  evaluateInLanes,
  laneForKind,
  NETWORK_METRIC_CONCURRENCY,
  type MetricLane,
} from '../metric-lanes.js';

type Item = {
  id: number;
  lane: MetricLane;
  metric: { definition: { kind: 'judge' | 'exec' } };
};

/** A stub metric whose kind puts it in the given lane. */
const item = (id: number, lane: MetricLane): Item => ({
  id,
  lane,
  metric: { definition: { kind: lane === 'network' ? 'judge' : 'exec' } },
});

/**
 * A stub metric runner. Each item records its start, waits for its own gate and records its
 * end, so a test decides finish order and reads overlap without real sleeps.
 */
const gatedRunner = Effect.fnUntraced(function* (items: readonly Item[]) {
  const gates = new Map<number, Deferred.Deferred<void>>();

  for (const { id } of items) gates.set(id, yield* Deferred.make<void>());
  const events: string[] = [];
  const active = { network: 0, sequential: 0, maxNetwork: 0, maxSequential: 0 };
  const interrupted: number[] = [];

  const run = ({ id, lane }: Item) =>
    Effect.gen(function* () {
      events.push(`start ${id}`);
      active[lane] += 1;
      active.maxNetwork = Math.max(active.maxNetwork, active.network);
      active.maxSequential = Math.max(active.maxSequential, active.sequential);
      const gate = gates.get(id);

      if (gate !== undefined) yield* Deferred.await(gate);
      active[lane] -= 1;
      events.push(`end ${id}`);

      return `result ${id}`;
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted.push(id))));

  /** Opens one gate, then lets the woken fiber run before the test continues. */
  const open = (id: number) =>
    Effect.gen(function* () {
      const gate = gates.get(id);

      if (gate !== undefined) yield* Deferred.succeed(gate, undefined);
      yield* Effect.yieldNow;
    });

  return { active, events, interrupted, open, run };
});

/** Lets every forked fiber run until it blocks on its gate. */
const settle = Effect.gen(function* () {
  for (let round = 0; round < 10; round += 1) yield* Effect.yieldNow;
});

const run = <A, E>(operation: Effect.Effect<A, E>) => Effect.runPromiseExit(operation);

test('judge and HTTP metrics take the network lane; exec and assertion run sequentially', () => {
  expect(
    (['judge', 'http', 'exec', 'assertion'] as const).map((kind) => [kind, laneForKind(kind)]),
  ).toStrictEqual([
    ['judge', 'network'],
    ['http', 'network'],
    ['exec', 'sequential'],
    ['assertion', 'sequential'],
  ]);
});

test('network metrics overlap and results keep authored order when a later one finishes first', async () => {
  const items = [item(0, 'network'), item(1, 'network'), item(2, 'network')];

  const exit = await run(
    Effect.gen(function* () {
      const stub = yield* gatedRunner(items);

      const fiber = yield* Effect.forkChild(evaluateInLanes(items, stub.run));

      yield* settle;
      const startedBeforeAnyEnd = [...stub.events];

      // Finish in reverse authored order.
      yield* stub.open(2);
      yield* stub.open(1);
      yield* stub.open(0);
      const results = yield* Fiber.join(fiber);

      return { events: stub.events, results, startedBeforeAnyEnd };
    }),
  );

  expect(exit).toStrictEqual(
    Exit.succeed({
      startedBeforeAnyEnd: ['start 0', 'start 1', 'start 2'],
      events: ['start 0', 'start 1', 'start 2', 'end 2', 'end 1', 'end 0'],
      results: ['result 0', 'result 1', 'result 2'],
    }),
  );
});

test('network metrics in flight never exceed the cap', async () => {
  const items = Array.from({ length: NETWORK_METRIC_CONCURRENCY + 2 }, (_, id) =>
    item(id, 'network'),
  );

  const exit = await run(
    Effect.gen(function* () {
      const stub = yield* gatedRunner(items);

      const fiber = yield* Effect.forkChild(evaluateInLanes(items, stub.run));

      yield* settle;
      const startedAtCap = stub.events.length;

      for (const { id } of items) yield* stub.open(id);
      yield* Fiber.join(fiber);

      return { maxNetwork: stub.active.maxNetwork, startedAtCap };
    }),
  );

  expect(exit).toStrictEqual(
    Exit.succeed({
      maxNetwork: NETWORK_METRIC_CONCURRENCY,
      startedAtCap: NETWORK_METRIC_CONCURRENCY,
    }),
  );
});

test('sequential metrics run one at a time in authored order beside the network lane', async () => {
  const items = [
    item(0, 'sequential'),
    item(1, 'network'),
    item(2, 'sequential'),
    item(3, 'sequential'),
  ];

  const exit = await run(
    Effect.gen(function* () {
      const stub = yield* gatedRunner(items);

      const fiber = yield* Effect.forkChild(evaluateInLanes(items, stub.run));

      yield* settle;
      // The network metric overlaps the first sequential metric; the second one waits.
      const firstWave = [...stub.events];
      yield* stub.open(0);
      yield* settle;
      yield* stub.open(2);
      yield* settle;
      yield* stub.open(3);
      yield* stub.open(1);
      const results = yield* Fiber.join(fiber);

      return { firstWave, events: stub.events, maxSequential: stub.active.maxSequential, results };
    }),
  );

  expect(exit).toStrictEqual(
    Exit.succeed({
      firstWave: ['start 1', 'start 0'],
      events: ['start 1', 'start 0', 'end 0', 'start 2', 'end 2', 'start 3', 'end 3', 'end 1'],
      maxSequential: 1,
      results: ['result 0', 'result 1', 'result 2', 'result 3'],
    }),
  );
});

test('interrupting the case interrupts every in-flight metric in both lanes', async () => {
  const items = [
    item(0, 'network'),
    item(1, 'sequential'),
    item(2, 'network'),
    item(3, 'sequential'),
  ];

  const exit = await run(
    Effect.gen(function* () {
      const stub = yield* gatedRunner(items);

      const fiber = yield* Effect.forkChild(evaluateInLanes(items, stub.run));

      yield* settle;
      yield* Fiber.interrupt(fiber);

      return { events: stub.events, interrupted: [...stub.interrupted].sort() };
    }),
  );

  // Metric 3 waits behind metric 1 in the sequential lane, so it never starts.
  expect(exit).toStrictEqual(
    Exit.succeed({ events: ['start 0', 'start 2', 'start 1'], interrupted: [0, 1, 2] }),
  );
});

test('the first failure interrupts the other in-flight metrics and fails the case', async () => {
  const items = [item(0, 'network'), item(1, 'network'), item(2, 'sequential')];
  const failure = new Error('metric infrastructure failed');

  const exit = await run(
    Effect.gen(function* () {
      const stub = yield* gatedRunner(items);

      // Metric 1 fails once the test opens its gate, after every lane has a metric in flight.
      const failing = (entry: Item) =>
        entry.id === 1
          ? stub.run(entry).pipe(Effect.andThen(Effect.fail(failure)))
          : stub.run(entry);

      const fiber = yield* Effect.forkChild(evaluateInLanes(items, failing));
      yield* settle;
      yield* stub.open(1);
      const result = yield* Fiber.await(fiber);

      return { interrupted: [...stub.interrupted].sort(), result };
    }),
  );

  expect(exit).toStrictEqual(Exit.succeed({ interrupted: [0, 2], result: Exit.fail(failure) }));
});
