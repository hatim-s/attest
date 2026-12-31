import type { JsonValue } from '@tasdiq/contracts';
import { LocalError } from '../../errors/index.js';

type MetricBuildErrorOptions = ErrorOptions & { details?: JsonValue; hint?: string };

/** Reports a metric script that cannot run in the cloud as one self-contained file. */
class MetricBuildError extends LocalError {
  constructor(script: string, reason: string, options?: MetricBuildErrorOptions) {
    super('project_invalid', `Metric script ${script} cannot be pushed. ${reason}`, {
      ...options,
      file: script,
    });
  }
}

export { MetricBuildError };
