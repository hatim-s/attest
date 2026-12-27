import type { ContractWarning } from '@tasdiq/contracts';

import type { InvocationResult } from '../types.js';

/** Records unconfirmed transport cleanup beside an already validated response. */
const transportCleanupWarning = (message: string): ContractWarning => ({
  code: 'transport_cleanup_unconfirmed',
  path: '/transport',
  message,
});

/** Keeps a validated result while applying the same warning to its final attempt. */
const keepCompletedReply = (
  result: InvocationResult | undefined,
  message: string,
): InvocationResult | undefined => {
  if (result?.status !== 'ok' || result.report?.ok !== true) return undefined;
  const { attempts, ...attempt } = result;

  const completed = {
    ...attempt,
    warnings: [...attempt.warnings, transportCleanupWarning(message)],
  };

  return { ...completed, attempts: [...attempts.slice(0, -1), completed] };
};

export { keepCompletedReply, transportCleanupWarning };
