import type { CaseVerdict, DiffCase } from '../store/types.js';
import type {
  CaseTransition,
  CaseTransitionKind,
  DiffSummary,
  MetricDelta,
  RunComparison,
  RunDiff,
} from './types.js';

/** Float-noise tolerance: 1e-9 dwarfs f64 ULPs at score scale but not meaningful score deltas. */
const SCORE_EQUALITY_EPSILON = 1e-9;

type DiffMetric = DiffCase['metrics'][number];

const metricsByName = (diffCase: DiffCase | undefined): Map<string, DiffMetric> =>
  new Map(diffCase?.metrics.map((metric) => [metric.metricName, metric]) ?? []);

const sortedMetricNames = (diffCase: DiffCase): string[] =>
  diffCase.metrics.map((metric) => metric.metricName).toSorted();

/** Verifies equal metric names and indistinguishable scores where both sides evaluated. */
const hasIdenticalMetricScores = (base: DiffCase, candidate: DiffCase): boolean => {
  const baseNames = sortedMetricNames(base);
  const candidateNames = sortedMetricNames(candidate);

  if (baseNames.length !== candidateNames.length) return false;

  if (!baseNames.every((name, index) => name === candidateNames[index])) return false;

  const candidateMetrics = metricsByName(candidate);
  let sharedScoreCount = 0;

  for (const baseMetric of base.metrics) {
    const candidateMetric = candidateMetrics.get(baseMetric.metricName);

    if (baseMetric.status !== 'evaluated' || candidateMetric?.status !== 'evaluated') continue;

    if (Math.abs(candidateMetric.score - baseMetric.score) >= SCORE_EQUALITY_EPSILON) return false;
    sharedScoreCount += 1;
  }

  return sharedScoreCount > 0;
};

/** Primary verdict transitions stay independent from flakiness annotations. */
const classifyTransition = (
  base: DiffCase | undefined,
  candidate: DiffCase | undefined,
): CaseTransitionKind => {
  if (!base) return 'added';

  if (!candidate) return 'removed';

  const basePassed = base.verdict === 'pass';
  const candidatePassed = candidate.verdict === 'pass';

  if (basePassed && candidatePassed) return 'still_passing';

  if (candidatePassed) return 'fixed';

  if (basePassed) return 'regressed';

  return 'still_failing';
};

const passed = (metric: DiffMetric | undefined): boolean =>
  metric?.status === 'evaluated' && metric.pass;

const scoreOf = (metric: DiffMetric | undefined): number | undefined =>
  metric?.status === 'evaluated' ? metric.score : undefined;

const computePassTransition = (
  base: DiffMetric | undefined,
  candidate: DiffMetric | undefined,
): MetricDelta['passTransition'] => {
  if (passed(base) && !passed(candidate)) return 'lost';

  if (!passed(base) && passed(candidate)) return 'gained';

  return 'unchanged';
};

const computeMetricDeltas = (
  base: DiffCase | undefined,
  candidate: DiffCase | undefined,
): MetricDelta[] => {
  const baseMetrics = metricsByName(base);
  const candidateMetrics = metricsByName(candidate);
  const metricNames = [...new Set([...baseMetrics.keys(), ...candidateMetrics.keys()])].toSorted();

  return metricNames.map((metricName) => {
    const baseMetric = baseMetrics.get(metricName);
    const candidateMetric = candidateMetrics.get(metricName);
    const baseScore = scoreOf(baseMetric);
    const candidateScore = scoreOf(candidateMetric);

    let metricDelta: MetricDelta = {
      metricName,
      baseScore,
      candidateScore,
      passTransition: computePassTransition(baseMetric, candidateMetric),
    };

    if (baseScore !== undefined && candidateScore !== undefined)
      metricDelta = { ...metricDelta, delta: candidateScore - baseScore };

    return metricDelta;
  });
};

const indexCases = (cases: DiffCase[]): Map<string, Map<string, DiffCase>> => {
  const suites = new Map<string, Map<string, DiffCase>>();

  for (const diffCase of cases) {
    const suite = suites.get(diffCase.suiteName) ?? new Map<string, DiffCase>();
    suite.set(diffCase.caseId, diffCase);
    suites.set(diffCase.suiteName, suite);
  }

  return suites;
};

const isComparableVerdict = (verdict: CaseVerdict): boolean =>
  verdict === 'pass' || verdict === 'fail';

/** Flags a pass/fail flip only when config, input, and metric scores are all indistinguishable. */
const isFlakinessSuspected = (
  base: DiffCase | undefined,
  candidate: DiffCase | undefined,
  comparison: RunComparison,
): boolean => {
  if (!base || !candidate) return false;

  return (
    comparison.baseConfigHash === comparison.candidateConfigHash &&
    base.inputHash === candidate.inputHash &&
    isComparableVerdict(base.verdict) &&
    isComparableVerdict(candidate.verdict) &&
    base.verdict !== candidate.verdict &&
    hasIdenticalMetricScores(base, candidate)
  );
};

const passRate = (passed: number, total: number): number => (total === 0 ? 0 : passed / total);

/**
 * Classifies two case collections in stable suite-and-case order. With `sharedOnly`, cases
 * present on one side count as coverage differences instead of additions or removals, because
 * partial runs never selected them.
 */
const classifyRuns = (
  baseCases: DiffCase[],
  candidateCases: DiffCase[],
  comparison: RunComparison,
): RunDiff => {
  const baseIndex = indexCases(baseCases);
  const candidateIndex = indexCases(candidateCases);
  const suiteNames = [...new Set([...baseIndex.keys(), ...candidateIndex.keys()])].toSorted();
  const transitions: CaseTransition[] = [];

  const counts: Record<CaseTransitionKind, number> = {
    added: 0,
    removed: 0,
    fixed: 0,
    regressed: 0,
    still_passing: 0,
    still_failing: 0,
  };

  const totals = { base: 0, basePassed: 0, candidate: 0, candidatePassed: 0 };
  let baseOnlyCases = 0;
  let candidateOnlyCases = 0;
  let flakySuspectCount = 0;

  for (const suiteName of suiteNames) {
    const baseSuite = baseIndex.get(suiteName);
    const candidateSuite = candidateIndex.get(suiteName);

    const caseIds = [
      ...new Set([...(baseSuite?.keys() ?? []), ...(candidateSuite?.keys() ?? [])]),
    ].toSorted();

    for (const caseId of caseIds) {
      const base = baseSuite?.get(caseId);
      const candidate = candidateSuite?.get(caseId);

      if (!base) candidateOnlyCases += 1;

      if (!candidate) baseOnlyCases += 1;

      if (comparison.sharedOnly === true && (!base || !candidate)) continue;

      if (base) {
        totals.base += 1;

        if (base.verdict === 'pass') totals.basePassed += 1;
      }

      if (candidate) {
        totals.candidate += 1;

        if (candidate.verdict === 'pass') totals.candidatePassed += 1;
      }

      const kind = classifyTransition(base, candidate);
      counts[kind] += 1;
      const flaky = isFlakinessSuspected(base, candidate, comparison);

      if (flaky) flakySuspectCount += 1;
      transitions.push({
        suiteName,
        caseId,
        kind,
        baseVerdict: base?.verdict,
        candidateVerdict: candidate?.verdict,
        metricDeltas: computeMetricDeltas(base, candidate),
        flakiness: flaky ? 'suspected' : undefined,
      });
    }
  }

  let summary: DiffSummary = {
    baseRunId: comparison.baseRunId,
    candidateRunId: comparison.candidateRunId,
    baseConfigHash: comparison.baseConfigHash,
    candidateConfigHash: comparison.candidateConfigHash,
    counts,
    flakySuspectCount,
    basePassRate: passRate(totals.basePassed, totals.base),
    candidatePassRate: passRate(totals.candidatePassed, totals.candidate),
  };

  if (comparison.sharedOnly === true)
    summary = {
      ...summary,
      ...{ coverage: { sharedCases: transitions.length, baseOnlyCases, candidateOnlyCases } },
    };

  return { summary, transitions };
};

export { classifyRuns };
