import type { ReactNode } from 'react';
import { EmptyState } from '../empty/empty-state.js';
import { fileDiagnostics, isFinalError } from './failure.js';
import { FileDiagnostics, FILE_ERRORS_TITLE } from './file-diagnostics.js';

type ReadErrorProps = {
  title: string;
  error: Error;
  onRetry: () => void;
  /** A link to the nearest page that still exists, for an answer another try cannot change. */
  back?: ReactNode;
};

/**
 * What a page shows in place of data it could not read. Another try is offered only when it can
 * help: after a passing failure, or after somebody fixed the project's files.
 */
const ReadError = ({ title, error, onRetry, back }: ReadErrorProps) => {
  const diagnostics = fileDiagnostics(error);
  const retry = { label: 'Try again', onAction: onRetry };

  if (diagnostics.length > 0)
    return (
      <EmptyState
        title={FILE_ERRORS_TITLE}
        description="Attest cannot read the project's tests until these are fixed."
        action={retry}
      >
        <FileDiagnostics diagnostics={diagnostics} />
      </EmptyState>
    );

  const leave = isFinalError(error) && back !== undefined;

  return (
    <EmptyState title={title} description={error.message} action={leave ? undefined : retry}>
      {leave && back}
    </EmptyState>
  );
};

export { ReadError };
