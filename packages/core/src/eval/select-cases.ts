type SelectCasesResult<T extends SelectableCase> = { cases: T[]; summary: CaseSelectionSummary };

import { createHash, randomUUID } from 'node:crypto';

import {
  AttestError,
  type CaseSelection,
  type CaseSelectionSummary,
  type EvalRunSelectedCase,
  type TestCase,
} from '@attest/contracts';

/** The fields of an authored case that selection filters and sampling read. */
type SelectableCase = Pick<EvalRunSelectedCase, 'test_id' | 'source'> & {
  case: Pick<TestCase, 'id' | 'tags' | 'folder'>;
};

type CaseSelectionErrorCode = 'invalid_selection' | 'case_not_found' | 'no_matching_cases';

/** Identifies invalid or empty selections independently of any host or CLI. */
class CaseSelectionError extends AttestError {
  declare readonly code: CaseSelectionErrorCode;
  readonly details: { missing_ids?: string[]; resource_type?: 'case' };
  readonly hint: string | undefined;

  constructor(
    code: CaseSelectionErrorCode,
    message: string,
    options: Partial<Pick<CaseSelectionError, 'details' | 'hint'>> = {},
  ) {
    super(code, message);
    this.details = options.details ?? {};
    this.hint = options.hint;
  }
}

/** Most names an error lists. */
const LISTED_NAME_LIMIT = 10;

const listNames = (names: Iterable<string>): string => {
  const unique = [...new Set(names)];
  const omitted = unique.length - LISTED_NAME_LIMIT;

  return `${unique.slice(0, LISTED_NAME_LIMIT).join(', ')}${omitted > 0 ? `, and ${omitted} more` : ''}`;
};

/** Says what the selection could have asked for, one line per filter that has values to offer. */
const noMatchingCases = (
  candidates: readonly SelectableCase[],
  { dataset_ids: datasetIds, folders, tags }: CaseSelection,
): CaseSelectionError => {
  if (candidates.length === 0) {
    return new CaseSelectionError('no_matching_cases', 'The selected tests have no cases.', {
      hint: 'Add one with `attest test case add <test-id>`, or import a file with `attest test case import <test-id> <file>`.',
    });
  }

  const cases = candidates.map(({ case: testCase }) => testCase);

  const filters = [
    { label: 'tag', wanted: tags, existing: cases.flatMap((testCase) => testCase.tags ?? []) },
    {
      label: 'folder',
      wanted: folders,
      existing: cases.flatMap(({ folder }) => (folder === undefined ? [] : [folder])),
    },
    {
      label: 'dataset',
      wanted: datasetIds,
      existing: candidates.flatMap(({ source }) =>
        source.kind === 'dataset' ? [source.dataset_id] : [],
      ),
    },
  ].flatMap(({ wanted, ...filter }) => (wanted === undefined ? [] : [{ ...filter, wanted }]));

  const asked = filters.map(({ label, wanted }) => `${label} ${wanted.join(', ')}`);

  const offered = filters.map(({ existing, label }) =>
    existing.length === 0
      ? `The selected tests have no ${label}s.`
      : `Existing ${label}s: ${listNames(existing)}.`,
  );

  return new CaseSelectionError(
    'no_matching_cases',
    `No case in the selected tests matches ${asked.join(' and ') || 'the filters'}.`,
    { hint: offered.join(' ') || undefined },
  );
};

/** One predicate per filter the selection sets; unset filters match everything. */
const selectionFilters = (
  selection: CaseSelection,
): Array<(candidate: SelectableCase) => boolean> => {
  const filters: Array<(candidate: SelectableCase) => boolean> = [];
  const { case_ids: caseIds, tags, folders, dataset_ids: datasetIds } = selection;

  if (caseIds !== undefined) filters.push(({ case: testCase }) => caseIds.includes(testCase.id));

  if (tags !== undefined) {
    filters.push(({ case: testCase }) => tags.every((tag) => testCase.tags?.includes(tag)));
  }

  if (folders !== undefined) {
    // Folder filters match whole path segments, so `billing` never matches `billing-other`.
    filters.push(({ case: testCase }) =>
      folders.some(
        (folder) => testCase.folder === folder || testCase.folder?.startsWith(`${folder}/`),
      ),
    );
  }

  if (datasetIds !== undefined) {
    filters.push(
      ({ source }) => source.kind === 'dataset' && datasetIds.includes(source.dataset_id),
    );
  }

  return filters;
};

const identity = (candidate: SelectableCase): string =>
  JSON.stringify([candidate.test_id, candidate.case.id]);

/**
 * Applies case, tag, folder, and dataset filters, then samples by seeded hash rank so the same
 * seed selects the same cases on any host. Selected cases keep their configured order. The
 * selection is assumed to be validated by `caseSelectionSchema`.
 */
const selectCases = <T extends SelectableCase>(
  candidates: readonly T[],
  selection: CaseSelection = {},
): SelectCasesResult<T> => {
  const identities = candidates.map(identity);

  if (new Set(identities).size !== identities.length) {
    throw new CaseSelectionError(
      'invalid_selection',
      'Duplicate case identities in the selection population.',
    );
  }

  const availableIds = new Set(candidates.map(({ case: testCase }) => testCase.id));
  const missing = selection.case_ids?.filter((id) => !availableIds.has(id)) ?? [];

  if (missing.length > 0) {
    throw new CaseSelectionError(
      'case_not_found',
      `Selected case ids do not exist: ${missing.join(', ')}.`,
      {
        details: { missing_ids: missing, resource_type: 'case' },
        hint:
          availableIds.size === 0
            ? 'The selected tests have no cases.'
            : `Cases in the selected tests: ${listNames(availableIds)}.`,
      },
    );
  }

  const filters = selectionFilters(selection);
  const matched = candidates.filter((candidate) => filters.every((matches) => matches(candidate)));

  if (matched.length === 0) throw noMatchingCases(candidates, selection);
  let cases = matched;
  let sample: CaseSelectionSummary['sample'];

  if (selection.sample !== undefined) {
    const { count } = selection.sample;
    sample = { count, seed: selection.sample.seed ?? randomUUID(), algorithm: 'hash-rank-v1' };
    const seed = sample.seed;

    const ranked = matched
      .map((candidate) => ({
        key: identity(candidate),
        rank: createHash('sha256')
          .update(JSON.stringify(['hash-rank-v1', seed, candidate.test_id, candidate.case.id]))
          .digest('hex'),
      }))
      .sort((a, b) => a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));

    const selected = new Set(ranked.slice(0, count).map(({ key }) => key));
    cases = matched.filter((candidate) => selected.has(identity(candidate)));
  }

  let summary: CaseSelectionSummary = {
    total_cases: candidates.length,
    matched_cases: matched.length,
    selected_cases: cases.length,
  };

  if (sample !== undefined) summary = { ...summary, sample };

  return { cases, summary };
};

export { CaseSelectionError, selectCases, type SelectableCase };
