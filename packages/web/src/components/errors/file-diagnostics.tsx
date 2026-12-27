import type { FileDiagnostic } from './failure.js';
import '../../styles/compact/controls.css';

const FILE_ERRORS_TITLE = "This project's files have errors";

/** One line per problem in the project's files: where it is, then what is wrong. */
const FileDiagnostics = ({ diagnostics }: { diagnostics: readonly FileDiagnostic[] }) => (
  <ul className="attest-diagnostics">
    {diagnostics.map(({ source, path, code, message }) => (
      <li key={JSON.stringify([source, path, code, message])}>
        <code>
          {source}
          {path !== undefined && `:${path}`}
        </code>{' '}
        {message}
      </li>
    ))}
  </ul>
);

export { FileDiagnostics, FILE_ERRORS_TITLE };
