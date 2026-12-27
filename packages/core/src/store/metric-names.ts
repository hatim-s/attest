import type { StoredStoryTurn } from './internal/record-schema.js';

/** The id of a metric, and in a story the turn it graded. */
type MetricName = { metric_id: string; turn_id?: string };

/** A story stores the metrics of all its turns in one list, each as `<turn index>:<metric id>`. */
const storyMetricPrefix = (turnIndex: number): string => `${turnIndex}:`;

/**
 * Reads the stored name of a metric. The turns of a story say which names they gave, because any
 * other metric may have a colon in its own name.
 */
const createMetricNamer = (
  storyTurns: readonly StoredStoryTurn[] | undefined,
): ((storedName: string) => MetricName) => {
  if (storyTurns === undefined) return (storedName) => ({ metric_id: storedName });

  const names = new Map(
    storyTurns.flatMap(({ metrics, turn_id, turn_index }) =>
      metrics.map(({ metricName }): [string, MetricName] => [
        `${storyMetricPrefix(turn_index)}${metricName}`,
        { metric_id: metricName, turn_id },
      ]),
    ),
  );

  // Older records left out a turn that a hook broke, but kept the metrics that graded it.
  const unstoredTurn = storyMetricPrefix(storyTurns.length);

  return (storedName) =>
    names.get(storedName) ?? {
      metric_id: storedName.startsWith(unstoredTurn)
        ? storedName.slice(unstoredTurn.length)
        : storedName,
    };
};

export { createMetricNamer, storyMetricPrefix, type MetricName };
