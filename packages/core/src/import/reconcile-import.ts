import { fingerprintCaseContent } from './canonical-import.js';
import { importDiagnostic, sortImportDiagnostics } from './import-diagnostics.js';
import {
  TabularImportError,
  type DedupedRows,
  type ImportDecision,
  type ImportDiagnostic,
  type NormalizedImportRow,
  type ReconciledImport,
  type TabularImportRequest,
} from './import-types.js';

type MatchBasis = NonNullable<ImportDecision['matched_by']>;

const collidesOutsideTarget = (row: NormalizedImportRow, request: TabularImportRequest): boolean =>
  (request.collisionContexts ?? []).some(
    ({ cases, requiredTags }) =>
      (requiredTags ?? []).every((tag) => (row.case.tags ?? []).includes(tag)) &&
      cases.some(({ id }) => id === row.case.id),
  );

const idMatchBasis = (row: NormalizedImportRow): MatchBasis =>
  row.identitySource === 'key' ? 'key' : 'id';

const conflictDestination = (matchedBy: MatchBasis): string => {
  if (matchedBy === 'content') return '';

  return '/id';
};

/** Without its own id, a case whose content changed looks new, and an update would add it again. */
const identityDiagnostics = (rows: readonly NormalizedImportRow[]): ImportDiagnostic[] =>
  rows.flatMap((row) =>
    row.identitySource === 'content'
      ? [
          importDiagnostic({
            code: 'case_identity_required',
            message: 'An update needs to know which case each record is.',
            hint: 'Map a column to id with --map id=<source>, or pass --key <source>.',
            sourceField: '<identity>',
            destinationPath: '/id',
            location: row.location,
          }),
        ]
      : [],
  );

/**
 * Applies the conflict policy to the target's existing cases. A record matches by its id. One
 * without an id or key of its own also matches by content. Existing cases absent from the source are never deleted.
 */
const reconcileRows = (deduped: DedupedRows, request: TabularImportRequest): ReconciledImport => {
  const conflict = request.onConflict ?? 'error';

  // Keep each case's fingerprint with its content so an update replaces both together.
  const entries = (request.existingCases ?? []).map((testCase) => {
    const cloned = structuredClone(testCase);

    return { testCase: cloned, fingerprint: fingerprintCaseContent(cloned) };
  });

  const diagnostics: ImportDiagnostic[] = [];
  const decisions: ImportDecision[] = [...deduped.decisions];
  let inserted = 0;
  let skipped = deduped.skipped;
  let updated = 0;

  if (conflict === 'update') diagnostics.push(...identityDiagnostics(deduped.rows));

  for (const row of deduped.rows) {
    if (collidesOutsideTarget(row, request)) {
      if (conflict === 'skip') {
        skipped += 1;
        decisions.push({ action: 'skip', case_id: row.case.id, matched_by: 'id', ...row.location });
        continue;
      }

      diagnostics.push(
        importDiagnostic({
          code: 'resolved_case_collision',
          message:
            'Imported case id collides with a direct or attached case outside the import target.',
          hint: 'Choose an explicit non-colliding id or use --on-conflict skip.',
          sourceField: 'id',
          destinationPath: '/id',
          location: row.location,
        }),
      );
      continue;
    }

    const idMatch = entries.find(({ testCase }) => testCase.id === row.case.id);

    const match =
      idMatch ??
      (row.identitySource === 'content'
        ? entries.find(({ fingerprint }) => fingerprint === row.contentFingerprint)
        : undefined);

    if (match === undefined) {
      entries.push({ testCase: row.case, fingerprint: row.contentFingerprint });
      inserted += 1;
      decisions.push({ action: 'insert', case_id: row.case.id });
      continue;
    }

    const matchedBy: MatchBasis = idMatch === undefined ? 'content' : idMatchBasis(row);
    const stableId = match.testCase.id;

    if (conflict === 'skip') {
      skipped += 1;
      decisions.push({ action: 'skip', case_id: stableId, matched_by: matchedBy, ...row.location });
      continue;
    }

    if (conflict === 'update') {
      match.testCase = { ...row.case, id: stableId };
      match.fingerprint = row.contentFingerprint;
      updated += 1;
      decisions.push({
        action: 'update',
        case_id: stableId,
        matched_by: matchedBy,
        ...row.location,
      });
      continue;
    }

    diagnostics.push(
      importDiagnostic({
        code: 'existing_case_conflict',
        message: `Imported case conflicts with existing ${matchedBy}.`,
        hint: 'Pass --on-conflict skip|update or repair the source identity.',
        sourceField: matchedBy,
        destinationPath: conflictDestination(matchedBy),
        location: row.location,
      }),
    );
  }

  if (diagnostics.length > 0) {
    throw new TabularImportError(
      'Imported cases conflict with existing project cases.',
      sortImportDiagnostics(diagnostics),
    );
  }

  return {
    cases: entries.map(({ testCase }) => testCase),
    counts: { inserted, read: deduped.rows.length + deduped.skipped, skipped, updated },
    decisions,
  };
};

export { reconcileRows };
