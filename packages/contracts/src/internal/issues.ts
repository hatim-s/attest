import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import * as SchemaIssue from 'effect/SchemaIssue';
import * as Predicate from 'effect/Predicate';

/** Stable diagnostics for consumers; native cause remains available for detailed inspection. */
type SchemaDiagnostic = {
  readonly code: SchemaIssue.Issue['_tag'];
  readonly path: readonly PropertyKey[];
  readonly message: string;
};

type ContractIssue = { path: string; message: string };

/** An issue whose text is not final yet: the branches of a union can each know other fields. */
type FoundIssue = SchemaDiagnostic & { readonly knownFields?: readonly string[] };

/** A failed check means the branch was right and a value was wrong; anything else is its shape. */
const branchMismatches = (issues: readonly FoundIssue[]): number =>
  issues.filter(({ code }) => code !== 'Filter').length;

/**
 * Keeps the issues of the union branches the input fits best. The other branches only complain
 * that the input was not written for them. An unknown field is reported once, with the fields that
 * any of these branches knows.
 */
const closestBranches = (branches: readonly FoundIssue[][]): FoundIssue[] => {
  const fewest = Math.min(...branches.map(branchMismatches));
  const closest = branches.filter((issues) => branchMismatches(issues) === fewest).flat();
  const byProblem = new Map<string, FoundIssue>();

  for (const issue of closest) {
    const key = JSON.stringify([issue.path.map(String), issue.message]);
    const knownFields = [...(byProblem.get(key)?.knownFields ?? []), ...(issue.knownFields ?? [])];

    byProblem.set(key, { ...issue, knownFields: [...new Set(knownFields)] });
  }

  return [...byProblem.values()];
};

/** Lists the fields an object may have. An unknown array item has none. */
const fieldNames = (ast: SchemaAST.AST): string[] =>
  SchemaAST.isObjects(ast) ? ast.propertySignatures.map(({ name }) => String(name)) : [];

/** Names the fields that would have been right, because a misspelled one is the usual cause. */
const describeUnknownField = (message: string, knownFields: readonly string[]): string =>
  knownFields.length === 0 ? message : `Unknown field. Known fields: ${knownFields.join(', ')}`;

/** Projects native issue trees without interpreting display text. */
// BOUNDARY: Native Standard Schema paths admit property keys or key-bearing path segments.
const projectIssues = (issue: SchemaIssue.Issue): SchemaDiagnostic[] => {
  const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

  const visit = (node: SchemaIssue.Issue, path: readonly PropertyKey[]): FoundIssue[] => {
    switch (node._tag) {
      case 'Pointer':
        return visit(node.issue, [...path, ...node.path]);
      case 'Encoding':
        return visit(node.issue, path);
      case 'Filter':
        return formatter(node).issues.map((entry) => ({
          code: 'Filter',
          path: [
            ...path,
            ...(entry.path ?? []).map((segment) =>
              Predicate.isPropertyKey(segment) ? segment : segment.key,
            ),
          ],
          message: entry.message,
        }));
      case 'Composite':
        return node.issues.flatMap((child) => visit(child, path));
      case 'AnyOf':
        if (node.issues.length)
          return closestBranches(node.issues.map((child) => visit(child, path)));
    }

    return formatter(node).issues.map((entry) => ({
      code: node._tag,
      knownFields: node._tag === 'UnexpectedKey' ? fieldNames(node.ast) : undefined,
      path: [
        ...path,
        ...(entry.path ?? []).map((segment) =>
          Predicate.isPropertyKey(segment) ? segment : segment.key,
        ),
      ],
      message: entry.message,
    }));
  };

  return visit(issue, []).map(({ code, path, message, knownFields = [] }) => ({
    code,
    path,
    message: code === 'UnexpectedKey' ? describeUnknownField(message, knownFields) : message,
  }));
};

/** One validation failure shape shared by Result, Effect and synchronous decoding. */
class SchemaDecodeError extends Error {
  readonly _tag = 'SchemaDecodeError';
  readonly issues: readonly SchemaDiagnostic[];
  /** Keeps native validation details alongside safe consumer diagnostics. */
  constructor(readonly cause: Schema.SchemaError) {
    super(cause.message, { cause });
    this.name = 'SchemaDecodeError';
    this.issues = projectIssues(cause.issue);
  }
}

/** Renders path-bearing diagnostics for protocol responses. */
const formatContractIssues = (issues: readonly SchemaDiagnostic[]): ContractIssue[] =>
  issues.map((issue) => ({
    path: issue.path.length ? issue.path.map(String).join('.') : '$',
    message: issue.message,
  }));

export {
  SchemaDecodeError,
  projectIssues,
  formatContractIssues,
  type SchemaDiagnostic,
  type ContractIssue,
};
