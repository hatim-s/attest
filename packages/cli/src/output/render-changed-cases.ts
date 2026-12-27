import { toTerminalLine } from '../commands/shared/terminal-text.js';

type ChangedCases = {
  change: 'fixed' | 'regressed';
  cases: readonly { test_id: string; case_id: string }[];
  /** How many more changed the same way, and the command that lists them. */
  omitted: number;
  listCommand: string;
};

/** Names the cases that changed one way since a baseline, for `eval run --baseline` and `diff`. */
const renderChangedCases = ({ cases, change, listCommand, omitted }: ChangedCases): string[] => [
  ...cases.map(({ test_id, case_id }) => `  ${change}: ${toTerminalLine(`${test_id}/${case_id}`)}`),
  ...(omitted === 0 ? [] : [`  ${omitted} more ${change} not shown. ${listCommand} lists them.`]),
];

export { renderChangedCases };
