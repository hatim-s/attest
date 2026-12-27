import { useId, type ReactNode } from 'react';
import '../../styles/compact/empty.css';

type EmptyStateProps = {
  title: string;
  description: string;
  /** Only supply an action when the current host supports it. */
  action?: { label: string; onAction: () => void };
  /** Optional authored CLI command, never constructed from an assumed endpoint. */
  command?: string;
  /** Details or links, above the action. */
  children?: ReactNode;
};

/** Explain the missing content and give the next available step without invented data. */
const EmptyState = ({ title, description, action, command, children }: EmptyStateProps) => {
  const titleId = useId();

  return (
    <section className="attest-empty" aria-labelledby={titleId}>
      <h2 className="attest-empty-title" id={titleId}>
        {title}
      </h2>
      <p className="attest-empty-description">{description}</p>
      {command && (
        <pre className="attest-empty-command">
          <code>{command}</code>
        </pre>
      )}
      {children}
      {action && (
        <button className="attest-empty-action" type="button" onClick={action.onAction}>
          {action.label}
        </button>
      )}
    </section>
  );
};

export { EmptyState, type EmptyStateProps };
