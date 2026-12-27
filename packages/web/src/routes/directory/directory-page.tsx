import { useId, useState } from 'react';
import { Navigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { ProjectOverviewEntry } from '@attest/api/contract';
import { useDashboardSource } from '../../api/api-client-context.js';
import { overviewsQueryOptions } from '../../api/queries/projects.js';
import { overviewPolicy } from '../../api/queries/refresh.js';
import { EmptyState } from '../../components/empty/empty-state.js';
import { ReadError } from '../../components/errors/read-error.js';
import { formatCount } from '../../lib/format.js';
import { DirectoryRow } from './directory-row.js';
import { soleProject } from './sole-project.js';
import '../../styles/compact/pages.css';

/** The place and the commands that add a project differ by host. */
const HOSTS = {
  local: {
    where: 'on this machine',
    description:
      'A project shows up here once it is registered. Run attest init in a new project, or attest project register <dir> for one that already has a manifest.',
    command: 'attest init',
  },
  cloud: {
    where: 'in this workspace',
    description: 'A project shows up here after its first revision is pushed from the CLI.',
    command: 'attest cloud push',
  },
} as const;

/** Matches the filter against what the row shows: name, key and local root. */
const matches = (entry: ProjectOverviewEntry, query: string) =>
  [entry.project.name, entry.project.key, entry.project.root ?? ''].some((value) =>
    value.toLowerCase().includes(query),
  );

/**
 * All projects: find one and open it. Each row reads only the precomputed overview. With a single
 * project there is nothing to find, so the address leads on to it, and a report to its run.
 */
const DirectoryPage = () => {
  const source = useDashboardSource();
  const overviews = useQuery({ ...overviewsQueryOptions(source), ...overviewPolicy(source) });
  const [filter, setFilter] = useState('');
  const filterId = useId();

  const { mode } = source.client;

  if (mode.kind === 'snapshot')
    return (
      <Navigate
        to="/projects/$projectKey/runs/$runId"
        params={{ projectKey: mode.projectKey, runId: mode.runId }}
        replace
      />
    );

  const sole = soleProject(source, overviews.data);

  if (sole !== undefined)
    return <Navigate to="/projects/$projectKey" params={{ projectKey: sole }} replace />;

  if (overviews.data === undefined) {
    return overviews.error === null ? (
      <p className="attest-loading" role="status">
        Loading projects...
      </p>
    ) : (
      <ReadError
        title="Could not load projects"
        error={overviews.error}
        onRetry={() => void overviews.refetch()}
      />
    );
  }

  const entries = overviews.data.items;

  // A report never gets here: it has already led on to its run.
  const { where, description, command } = HOSTS[source.kind === 'cloud' ? 'cloud' : 'local'];

  if (entries.length === 0)
    return <EmptyState title="No projects yet" description={description} command={command} />;

  const query = filter.trim().toLowerCase();
  const visible = entries.filter((entry) => matches(entry, query));

  return (
    <>
      <div className="attest-page-head">
        <div className="attest-page-title">
          <h1>Projects</h1>
          <p className="attest-sub">
            {formatCount(entries.length, 'project')} {where}
          </p>
        </div>
        <div className="attest-page-end">
          <label className="attest-sr-only" htmlFor={filterId}>
            Find a project
          </label>
          <input
            id={filterId}
            className="attest-search"
            type="search"
            placeholder="Find a project"
            autoComplete="off"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
      </div>
      <section className="attest-card" aria-label="Projects">
        <table className="attest-table">
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col" className="attest-num attest-hide-narrow">
                Evals
              </th>
              <th scope="col">Latest results</th>
              <th scope="col" className="attest-hide-narrow">
                Last run
              </th>
              <th scope="col" className="attest-go">
                <span className="attest-sr-only">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => (
              <DirectoryRow key={entry.project.key} entry={entry} />
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={5}>
                  <div className="attest-nores" role="status">
                    <span>No projects match</span>
                    <button
                      type="button"
                      className="attest-chip-x"
                      aria-label={`Remove filter "${filter.trim()}"`}
                      onClick={() => setFilter('')}
                    >
                      &quot;{filter.trim()}&quot;<span aria-hidden="true">&times;</span>
                    </button>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </>
  );
};

export { DirectoryPage };
