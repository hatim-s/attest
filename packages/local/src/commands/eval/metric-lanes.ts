import { type MetricResource } from '@attest/contracts';
import * as Effect from 'effect/Effect';

/** The most network metrics (judge and HTTP) one case keeps in flight at once. */
const NETWORK_METRIC_CONCURRENCY = 4;

/**
 * Which lane a metric runs in. Network metrics wait on a provider or remote endpoint and can
 * overlap. Sequential metrics run one at a time in authored order, because exec metrics may touch
 * shared project files and the sandbox command transport stages a fixed request path.
 */
type MetricLane = 'network' | 'sequential';

type MetricKind = MetricResource['definition']['kind'];

/**
 * Picks the lane for a metric kind. The switch has no default branch, so a new kind fails to
 * compile until someone decides whether it may overlap other metrics.
 */
const laneForKind = (kind: MetricKind): MetricLane => {
  switch (kind) {
    case 'judge':
    case 'http':
      return 'network';
    case 'exec':
    case 'assertion':
      return 'sequential';
  }
};

/** Anything carrying a metric resource, such as a case's resolved attached metric. */
type LanedMetric = { metric: { definition: { kind: MetricKind } } };

/**
 * Runs a case's metrics in two lanes and returns the results in input order.
 *
 * ```text
 * network lane:    m0 ─┐  up to NETWORK_METRIC_CONCURRENCY at once
 *                  m2 ─┤
 * sequential lane: m1 ──▶ m3 ──▶ m4   one at a time, authored order
 * both lanes run side by side; results are put back at their input index
 * ```
 *
 * The first failure in time fails the case and interrupts every other in-flight metric in both
 * lanes. Interrupting the caller interrupts every in-flight metric, and no metric fiber outlives
 * this effect.
 */
const evaluateInLanes = <T extends LanedMetric, A, E, R>(
  items: readonly T[],
  run: (item: T) => Effect.Effect<A, E, R>,
): Effect.Effect<A[], E, R> =>
  Effect.gen(function* () {
    const indexed = items.map((item, index) => ({
      item,
      index,
      lane: laneForKind(item.metric.definition.kind),
    }));

    const network = indexed.filter(({ lane }) => lane === 'network');
    const sequential = indexed.filter(({ lane }) => lane === 'sequential');

    // Each result carries its input index, so the lanes can finish in any order.
    const runIndexed = ({ item, index }: { item: T; index: number }) =>
      Effect.map(run(item), (value) => ({ index, value }));

    const [networkResults, sequentialResults] = yield* Effect.all(
      [
        Effect.forEach(network, runIndexed, { concurrency: NETWORK_METRIC_CONCURRENCY }),
        Effect.forEach(sequential, runIndexed),
      ],
      { concurrency: 2 },
    );

    return [...networkResults, ...sequentialResults]
      .sort((left, right) => left.index - right.index)
      .map(({ value }) => value);
  });

export { evaluateInLanes, laneForKind, NETWORK_METRIC_CONCURRENCY, type MetricLane };
