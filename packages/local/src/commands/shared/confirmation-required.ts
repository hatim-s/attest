import { LocalError, type LocalErrorOptions } from '../../errors/index.js';

/** The one error for a change that needs `--yes` when nobody can answer a prompt. */
const confirmationRequired = (
  message: string,
  details?: LocalErrorOptions['details'],
): LocalError =>
  new LocalError('cli_missing_input', message, {
    path: '--yes',
    hint: 'Preview the change with `--dry-run`, then pass `--yes` to apply it.',
    details,
  });

export { confirmationRequired };
