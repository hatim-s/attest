import { isJsonObject, isString } from '@attest/contracts';
import { failedCheckReasons, type StoredMetricEvaluation } from '@attest/core/records';
import { StatusMark } from '../../components/marks/status-mark.js';
import { ValueBlock } from '../../components/values/value-block.js';
import { formatCount, formatScore } from '../../lib/format.js';

type CheckEvidence = {
  metrics: readonly StoredMetricEvaluation[];
  expectedMetrics: readonly string[];
};

const passed = (metric: StoredMetricEvaluation) => metric.status === 'evaluated' && metric.pass;

/** Without an output every check reports this one error, so the page says it once for all of them. */
const hadNoOutput = (metric: StoredMetricEvaluation) =>
  metric.status === 'error' && metric.error.kind === 'skipped_no_output';

/** Why a check did not pass: each failed assertion, else the evaluator's error or rationale. */
const checkReasons = (metric: StoredMetricEvaluation): string[] => {
  const reasons = failedCheckReasons(metric);

  if (reasons.length > 0) return reasons;

  if (metric.status === 'error') return [metric.error.message];

  return metric.rationale === undefined || metric.rationale.trim() === '' ? [] : [metric.rationale];
};

/** What a scorer process printed before it failed. */
const scorerStderr = (metric: StoredMetricEvaluation): string | undefined => {
  const stderr = isJsonObject(metric.details) ? metric.details.stderr : undefined;

  return metric.status === 'error' && isString(stderr) && stderr.trim() !== '' ? stderr : undefined;
};

/** One check: its name and kind, the score, the reasons it gave, and a failed scorer's stderr. */
const CheckRow = ({ metric }: { metric: StoredMetricEvaluation }) => {
  const reasons = passed(metric)
    ? [metric.rationale ?? ''].filter((reason) => reason !== '')
    : checkReasons(metric);

  const stderr = scorerStderr(metric);

  return (
    <li data-pass={passed(metric)}>
      <StatusMark tone={passed(metric) ? 'passing' : 'failing'} />
      <span className="attest-an">
        <code>{metric.metricName}</code> <span className="attest-dim">{metric.kind}</span>
      </span>
      <span className="attest-dim">
        {metric.status === 'evaluated' ? `score ${formatScore(metric.score)}` : 'did not evaluate'}
      </span>
      {reasons.map((reason, index) => (
        <p key={index} className={passed(metric) ? 'attest-why' : 'attest-why attest-hot'}>
          {reason}
        </p>
      ))}
      {stderr !== undefined && (
        <div className="attest-why">
          <ValueBlock title={`${metric.metricName} stderr`} value={stderr} format="log" />
        </div>
      )}
    </li>
  );
};

const missingMetrics = ({ metrics, expectedMetrics }: CheckEvidence) =>
  expectedMetrics.filter((name) => !metrics.some((metric) => metric.metricName === name));

/**
 * The checks that did not pass, each with its reasons. An expected check with no evaluation is
 * named, since it makes the case an error. Renders nothing when every check passed.
 */
const FailedChecks = (evidence: CheckEvidence) => {
  const failing = evidence.metrics.filter((metric) => !passed(metric) && !hadNoOutput(metric));
  const missing = missingMetrics(evidence);
  const count = failing.length + missing.length;

  if (count === 0) return null;

  return (
    <section className="attest-ev-sec" aria-label="Failed checks">
      <h3>
        Failed checks{' '}
        <span className="attest-dim">
          {count} of {evidence.metrics.length + missing.length}
        </span>
      </h3>
      {failing.length > 0 && (
        <ul className="attest-checks">
          {failing.map((metric) => (
            <CheckRow key={metric.metricName} metric={metric} />
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <p className="attest-hot">Expected but not evaluated: {missing.join(', ')}.</p>
      )}
    </section>
  );
};

/** The checks that need no attention: passed ones, folded when another failed, or none at all. */
const PassedChecks = (evidence: CheckEvidence) => {
  const passing = evidence.metrics.filter(passed);
  const allPassed = passing.length === evidence.metrics.length;
  const skipped = evidence.metrics.filter(hadNoOutput);

  if (
    skipped.length > 0 ||
    (evidence.metrics.length === 0 && missingMetrics(evidence).length === 0)
  )
    return (
      <section className="attest-ev-sec" aria-label="Checks">
        <h3>Checks</h3>
        <p className="attest-dim">
          {skipped.length === 0
            ? 'No checks ran.'
            : `Not run, because there is no output to check: ${skipped.map((metric) => metric.metricName).join(', ')}.`}
        </p>
      </section>
    );

  if (passing.length === 0) return null;

  return (
    <section className="attest-ev-sec attest-ev-fold" aria-label="Passed checks">
      <details className="attest-disc attest-disc-sm" open={allPassed}>
        <summary>{formatCount(passing.length, 'passed check')}</summary>
        <ul className="attest-checks">
          {passing.map((metric) => (
            <CheckRow key={metric.metricName} metric={metric} />
          ))}
        </ul>
      </details>
    </section>
  );
};

export { FailedChecks, PassedChecks, type CheckEvidence };
