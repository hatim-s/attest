import { ApiError } from '@tasdiq/api/client';
import { fileDiagnostics } from './failure.js';
import { FileDiagnostics, FILE_ERRORS_TITLE } from './file-diagnostics.js';
import '../../styles/compact/controls.css';

/**
 * A failed request in the Compact style: its message, then what the CLI or project loader
 * reported when the API sent diagnostics.
 */
const ErrorNotice = ({ error }: { error: Error }) => {
  const files = fileDiagnostics(error);

  if (files.length > 0)
    return (
      <div className="tasdiq-error" role="alert">
        <p>{FILE_ERRORS_TITLE}</p>
        <FileDiagnostics diagnostics={files} />
      </div>
    );

  const diagnostics = error instanceof ApiError ? error.details : undefined;

  return (
    <div className="tasdiq-error" role="alert">
      <p>{error.message}</p>
      {diagnostics !== undefined && (
        <dl>
          <dt>Code</dt>
          <dd>
            <code>{diagnostics.code}</code>
          </dd>
          {diagnostics.path !== undefined && (
            <>
              <dt>Path</dt>
              <dd>
                <code>{diagnostics.path}</code>
              </dd>
            </>
          )}
          {diagnostics.hint !== undefined && (
            <>
              <dt>Hint</dt>
              <dd>{diagnostics.hint}</dd>
            </>
          )}
          {diagnostics.details !== undefined && (
            <>
              <dt>Details</dt>
              <dd>
                <pre>{JSON.stringify(diagnostics.details, null, 2)}</pre>
              </dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
};

export { ErrorNotice };
