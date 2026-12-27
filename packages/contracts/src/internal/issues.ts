import * as Schema from 'effect/Schema';
import * as SchemaAST from 'effect/SchemaAST';
import * as SchemaIssue from 'effect/SchemaIssue';
import * as Predicate from 'effect/Predicate';

/** Stable diagnostics for consumers; native cause remains available for detailed inspection. */
type SchemaDiagnostic = {
  /** `Limit` is a failed check on a size, whose message reads on from the name of the field. */
  readonly code: SchemaIssue.Issue['_tag'] | 'Limit';
  readonly path: readonly PropertyKey[];
  readonly message: string;
};

type ContractIssue = { path: string; message: string };

/** An issue whose text is not final yet: the branches of a union can each know other fields. */
type FoundIssue = SchemaDiagnostic & { readonly knownFields?: readonly string[] };

/**
 * Counts what is wrong with the shape of a branch, as the problems with its own fields and then all
 * of them. A failed check does not count: there the branch was right and a value was wrong. A
 * problem further inside says more for a branch than against it, because the field around it fits.
 */
const branchMismatches = (issues: readonly FoundIssue[], depth: number): [number, number] => {
  const mismatches = issues.filter(({ code }) => code !== 'Filter' && code !== 'Limit');

  return [mismatches.filter(({ path }) => path.length <= depth + 1).length, mismatches.length];
};

const pathKey = (path: readonly PropertyKey[]): string => JSON.stringify(path.map(String));

/**
 * Keeps the issues of the union branches the input fits best. The other branches only complain
 * that the input was not written for them. An unknown field is reported once, with the fields that
 * any of these branches knows. `depth` is the length of the path to the union.
 */
const closestBranches = (branches: readonly FoundIssue[][], depth: number): FoundIssue[] => {
  const ranked = branches.map((issues) => ({ issues, rank: branchMismatches(issues, depth) }));

  const [best] = ranked
    .map(({ rank }) => rank)
    .toSorted(([own, all], [otherOwn, otherAll]) => own - otherOwn || all - otherAll);

  const closest = ranked.filter(({ rank }) => rank[0] === best?.[0] && rank[1] === best[1]);
  const byProblem = new Map<string, FoundIssue & { branches: number }>();

  for (const issue of closest.flatMap(({ issues }) => issues)) {
    const key = `${pathKey(issue.path)} ${issue.message}`;
    const seen = byProblem.get(key);
    const knownFields = [...(seen?.knownFields ?? []), ...(issue.knownFields ?? [])];

    byProblem.set(key, {
      ...issue,
      branches: (seen?.branches ?? 0) + 1,
      knownFields: [...new Set(knownFields)],
    });
  }

  const problems = [...byProblem.values()];

  // An unknown field already lists what could stand there. A field that only some of the branches
  // miss is one of those, so it would repeat the list one line at a time.
  const listsAlternatives = (missing: FoundIssue): boolean =>
    problems.some(
      ({ knownFields, path }) =>
        knownFields?.includes(String(missing.path.at(-1))) === true &&
        pathKey(path.slice(0, -1)) === pathKey(missing.path.slice(0, -1)),
    );

  return problems.filter(
    (problem) =>
      problem.code !== 'MissingKey' ||
      problem.branches === closest.length ||
      !listsAlternatives(problem),
  );
};

/** Lists the fields an object may have. An unknown array item has none. */
const fieldNames = (ast: SchemaAST.AST): string[] =>
  SchemaAST.isObjects(ast) ? ast.propertySignatures.map(({ name }) => String(name)) : [];

/** Names the fields that would have been right, because a misspelled one is the usual cause. */
const describeUnknownField = (message: string, knownFields: readonly string[]): string =>
  knownFields.length === 0 ? message : `Unknown field. Known fields: ${knownFields.join(', ')}`;

const countOf = (count: number, unit: string): string =>
  `${String(count)} ${unit}${count === 1 ? '' : 's'}`;

type LimitContext = { isList: boolean; path: readonly PropertyKey[] };

const describeMinimumLength = (length: number, { isList, path }: LimitContext): string => {
  if (isList) return `needs at least ${countOf(length, 'item')}`;

  if (length > 1) return `needs at least ${countOf(length, 'character')}`;

  return /(?:^|_)path$/u.test(String(path.at(-1))) ? 'needs a path' : 'needs a value';
};

/** Where each size check of Effect keeps its bound, and how to say it after the name of a field. */
const LIMITS = new Map<
  string,
  { bound: string; describe: (bound: number, context: LimitContext) => string }
>([
  ['effect/schema/isMinLength', { bound: 'minLength', describe: describeMinimumLength }],
  [
    'effect/schema/isMaxLength',
    {
      bound: 'maxLength',
      describe: (length, { isList }) =>
        `takes at most ${countOf(length, isList ? 'item' : 'character')}`,
    },
  ],
  [
    'effect/schema/isGreaterThanOrEqualTo',
    { bound: 'minimum', describe: (minimum) => `takes at least ${String(minimum)}` },
  ],
  [
    'effect/schema/isLessThanOrEqualTo',
    { bound: 'maximum', describe: (maximum) => `takes at most ${String(maximum)}` },
  ],
  [
    'effect/schema/isGreaterThan',
    { bound: 'exclusiveMinimum', describe: (minimum) => `takes a number above ${String(minimum)}` },
  ],
  [
    'effect/schema/isLessThan',
    { bound: 'exclusiveMaximum', describe: (maximum) => `takes a number below ${String(maximum)}` },
  ],
]);

/**
 * Says which size a value needs, so that it reads on from a name: `--concurrency takes at most 256`.
 * Returns nothing for a check that is not about size, or that was written with its own message.
 */
const describeLimit = (
  { filter: { annotations } }: SchemaIssue.Filter,
  context: LimitContext,
): string | undefined => {
  if (annotations?.message !== undefined || annotations?.representation === undefined)
    return undefined;
  const { id, payload } = annotations.representation;
  const limit = LIMITS.get(id);

  if (limit === undefined || !Predicate.hasProperty(payload, limit.bound)) return undefined;
  const bound = payload[limit.bound];

  return Predicate.isNumber(bound) ? limit.describe(bound, context) : undefined;
};

/** Lists the branches of a union and of the unions directly inside it, which compete as one list. */
const unionBranches = (node: SchemaIssue.Issue): readonly SchemaIssue.Issue[] =>
  node._tag === 'AnyOf' && node.issues.length > 0 ? node.issues.flatMap(unionBranches) : [node];

/** Projects native issue trees without interpreting display text. */
// BOUNDARY: Native Standard Schema paths admit property keys or key-bearing path segments.
const projectIssues = (issue: SchemaIssue.Issue): SchemaDiagnostic[] => {
  const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

  const visit = (
    node: SchemaIssue.Issue,
    path: readonly PropertyKey[],
    isList = false,
  ): FoundIssue[] => {
    switch (node._tag) {
      case 'Pointer':
        return visit(node.issue, [...path, ...node.path]);
      case 'Encoding':
        return visit(node.issue, path);
      case 'Filter': {
        const limit = describeLimit(node, { isList, path });

        if (limit !== undefined) return [{ code: 'Limit', path, message: limit }];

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
      }

      case 'Composite':
        return node.issues.flatMap((child) => visit(child, path, SchemaAST.isArrays(node.ast)));
      case 'AnyOf':
        if (node.issues.length)
          return closestBranches(
            unionBranches(node).map((child) => visit(child, path)),
            path.length,
          );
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
