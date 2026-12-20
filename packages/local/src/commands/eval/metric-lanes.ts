import * as Effect from 'effect/Effect';

/** The most network metrics (judge and HTTP) one case keeps in flight at once. */
const NETWORK_METRIC_CONCURRENCY = 4;

/**
 * Which lane a metric runs in. Network metrics wait on a provider or remote endpoint and can
 * overlap. Local metrics (exec and assertion) run one at a time in authored order, because exec
 * metrics may touch shared project files and the sandbox command transport stages a fixed path.
 */
type MetricLane = 'network' | 'local';

/**
 * Runs a case's metrics in two lanes and returns the results in input order.
 *
 * ```text
 * network lane: m0 ─┐  up to NETWORK_METRIC_CONCURRENCY at once
 *               m2 ─┤
 * local lane:   m1 ──▶ m3 ──▶ m4   one at a time, authored order
 * both lanes run side by side; results are put back at their input index
 * ```
 *
 * The first failure interrupts every other in-flight metric in both lanes and becomes the
 * result, as the earlier sequential loop stopped at its first failure. Interrupting the caller
 * interrupts every in-flight metric, and no metric fiber outlives this effect.
 */
const evaluateInLanes = <T, A, E, R>(
  items: readonly T[],
  laneOf: (item: T) => MetricLane,
  run: (item: T) => Effect.Effect<A, E, R>,
): Effect.Effect<A[], E, R> =>
  Effect.gen(function* () {
    const indexed = items.map((item, index) => ({ item, index }));
    const network = indexed.filter(({ item }) => laneOf(item) === 'network');
    const local = indexed.filter(({ item }) => laneOf(item) === 'local');

    // Each result carries its input index, so the lanes can finish in any order.
    const runIndexed = ({ item, index }: { item: T; index: number }) =>
      Effect.map(run(item), (value) => ({ index, value }));

    const [networkResults, localResults] = yield* Effect.all(
      [
        Effect.forEach(network, runIndexed, { concurrency: NETWORK_METRIC_CONCURRENCY }),
        Effect.forEach(local, runIndexed),
      ],
      { concurrency: 2 },
    );

    return [...networkResults, ...localResults]
      .sort((left, right) => left.index - right.index)
      .map(({ value }) => value);
  });

export { evaluateInLanes, NETWORK_METRIC_CONCURRENCY, type MetricLane };
