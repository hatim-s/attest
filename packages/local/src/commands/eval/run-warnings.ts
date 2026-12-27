import type { ContractWarning } from '@attest/contracts';

type RunWarnings = {
  record: (warnings: readonly ContractWarning[]) => ContractWarning[];
  print: (warnings: readonly ContractWarning[]) => void;
};

/** Shares one process-observer notice across the agents and hooks of an eval run. */
const createRunWarnings = (): RunWarnings => {
  let observerNoticePrinted = false;
  let observerNoticeRecorded = false;

  const print = (warnings: readonly ContractWarning[]): void => {
    for (const warning of warnings) {
      if (warning.code === 'process_observer_missing') {
        if (observerNoticePrinted) continue;
        observerNoticePrinted = true;
      }

      process.emitWarning(warning.message);
    }
  };

  const record = (warnings: readonly ContractWarning[]): ContractWarning[] =>
    warnings.filter((warning) => {
      if (warning.code !== 'process_observer_missing') return true;
      print([warning]);

      if (observerNoticeRecorded) return false;
      observerNoticeRecorded = true;

      return true;
    });

  return { print, record };
};

export { createRunWarnings, type RunWarnings };
