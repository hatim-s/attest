import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { CaseTransition } from '@attest/core/records';
import { ROW_LINK, rowLinkProps } from '../../lib/row-link.js';
import { CaseAnswers } from './case-answers.js';

/** The changes worth a row, worst first. Unchanged cases only count. */
const LISTED = ['regressed', 'fixed', 'added', 'removed'] as const;

type ListedKind = (typeof LISTED)[number];

const KIND_WORDS = {
  regressed: 'Regressed',
  fixed: 'Fixed',
  added: 'New in this run',
  removed: 'Not in this run',
} as const satisfies Record<ListedKind, string>;

type ChangedCaseProps = {
  projectKey: string;
  suiteName: string;
  runId: string;
  baseRunId: string;
  kind: ListedKind;
  transition: CaseTransition;
};

/** One case whose result changed. The row opens the case; its button shows both answers here. */
const ChangedCase = (props: ChangedCaseProps) => {
  const { projectKey, suiteName, runId, baseRunId, kind, transition } = props;
  const { caseId } = transition;
  const [open, setOpen] = useState(false);

  const runIds = kind === 'added' ? [runId] : kind === 'removed' ? [baseRunId] : [baseRunId, runId];

  return (
    <>
      <li {...rowLinkProps}>
        {/* A case that is not in this run opens where it last ran. */}
        <Link
          {...ROW_LINK}
          className="attest-an"
          to="/projects/$projectKey/evals/$suiteName/runs/$runId/cases/$caseId"
          params={{ projectKey, suiteName, runId: kind === 'removed' ? baseRunId : runId, caseId }}
          title={caseId}
        >
          {caseId}
        </Link>
        <span className="attest-why">
          <button
            type="button"
            className="attest-mini-btn"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} the answers of ${caseId}`}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide' : 'Show'} {runIds.length === 1 ? 'answer' : 'both answers'}
          </button>
          {transition.flakiness === 'suspected' && ' Scores barely moved; may be flaky.'}
        </span>
        <span className={kind === 'regressed' ? 'attest-hot' : 'attest-dim'}>
          {KIND_WORDS[kind]}
        </span>
      </li>
      {open && (
        <li className="attest-answers-row">
          <CaseAnswers
            projectKey={projectKey}
            suiteName={suiteName}
            caseId={caseId}
            runIds={runIds}
          />
        </li>
      )}
    </>
  );
};

export { ChangedCase, LISTED, type ListedKind };
