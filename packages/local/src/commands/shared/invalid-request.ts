import {
  COMMAND_REQUEST_SCHEMA_ID,
  IDENTIFIER_LIMIT,
  isString,
  parseWithSchema,
  parseWithSchemaSync,
  redactTyped,
  resolveJsonPointer,
  resourceIdSchema,
  toJsonPointer,
  type JsonValue,
  type SchemaDiagnostic,
} from '@tasdiq/contracts';
import * as Schema from 'effect/Schema';

import { LocalError, type CallerPath } from '../../errors/index.js';
import { missingRun } from '../run-store/resolve-run.js';
import { schemaIssueDiagnostics } from '../../internal/schema-issue-diagnostics.js';

type RejectedRequest = {
  command: string;
  /** What the caller tried to send. A draft from flags may hold undefined fields. */
  document: unknown;
  issues: readonly SchemaDiagnostic[];
  /** The flag that named the document, such as `--from-json`; absent for a request from flags. */
  source?: CallerPath;
};

type Problem = Pick<LocalError, 'message'> & { hint?: string };

/** Fields that point to a resource, with the type they point to. */
const REFERENCE_TYPES = new Map([
  ['agent_id', 'agent'],
  ['case_id', 'case'],
  ['case_ids', 'case'],
  ['dataset_id', 'dataset'],
  ['dataset_ids', 'dataset'],
  ['metric_id', 'metric'],
  ['test_id', 'test'],
  ['test_ids', 'test'],
]);

const RUN_REFERENCES = ['run_id', 'baseline_run_id'];

/** Names the resource type a command works on: `test.dataset.import` is about a dataset. */
const commandResource = (command: string): string => command.split('.').at(-2) ?? 'resource';

/** Says which kind of id sits at a path, or nothing when the field holds something else. */
const idKindAt = (command: string, path: readonly PropertyKey[]): string | undefined => {
  const names = path.filter(isString);
  const field = names.at(-1);

  if (field === undefined) return undefined;

  if (field === 'id') return names.at(-2)?.replace(/s$/u, '') ?? commandResource(command);

  return field === 'new_id' ? commandResource(command) : REFERENCE_TYPES.get(field);
};

/** Turns a display name into the id it probably stands for, such as `My Test` into `my-test`. */
const suggestId = (value: string): string | undefined => {
  const id = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^[^a-z]+|-+$/gu, '');

  return parseWithSchema(resourceIdSchema, id).ok ? id : undefined;
};

const describeId = (kind: string, value: string, isNew: boolean): Problem => {
  if (value.length > IDENTIFIER_LIMIT) {
    return {
      message: `This ${kind} id is too long.`,
      hint: `Use up to ${IDENTIFIER_LIMIT} characters.`,
    };
  }

  const shown = redactTyped(value);
  // A suggestion is made of the same text, so a secret would come back in lowercase.
  const suggestion = shown === value ? suggestId(value) : undefined;
  const example = suggestion === undefined ? '' : `, like ${suggestion}`;

  return {
    message: `"${shown}" is not a valid ${kind} id.`,
    hint: `Use lowercase letters, digits and hyphens, and start with a letter${example}.${isNew && kind !== 'case' ? ' Put the display name in --name.' : ''}`,
  };
};

/** Reads the rejected value. */
// BOUNDARY: The document failed its schema, so only its JSON form is known here.
const rejectedValue = (
  document: unknown,
  path: SchemaDiagnostic['path'],
): JsonValue | undefined => {
  const json = parseWithSchemaSync(Schema.Json, JSON.parse(JSON.stringify(document)));
  const resolved = resolveJsonPointer(json, toJsonPointer(path));

  return resolved.found ? resolved.value : undefined;
};

const describeIssue = (
  { command, document }: RejectedRequest,
  { code, message, path }: SchemaDiagnostic,
): Problem => {
  const value = rejectedValue(document, path);
  const field = path.at(-1);

  const kind = idKindAt(command, path);

  // A field that does not belong here may hold a correct id.
  if (isString(value) && kind !== undefined && code !== 'UnexpectedKey') {
    return describeId(kind, value, field === 'id' && command.endsWith('.add'));
  }

  const place = path.length === 0 ? 'The request' : toJsonPointer(path);

  if (code === 'MissingKey') return { message: `${place} is missing from the request.` };

  if (code === 'UnexpectedKey') return { message: `${place} is not a field of this request.` };

  if (code === 'Limit') return { message: `${place} ${message}.` };

  return { message: `${place} is not valid: ${message}.` };
};

/**
 * Builds the error for a request that failed its schema. The message is about the first problem,
 * in the words of the command line, and `details.diagnostics` holds all of them.
 */
const invalidRequest = (request: RejectedRequest): LocalError => {
  const { command, issues, source } = request;
  const [first] = issues;
  const field = first?.path.at(-1);

  // No run has an id of the wrong form, so it is a missing run, as in the commands without a request.
  if (
    first !== undefined &&
    first.code !== 'UnexpectedKey' &&
    isString(field) &&
    RUN_REFERENCES.includes(field)
  ) {
    const runId = rejectedValue(request.document, first.path);

    if (isString(runId)) return missingRun(runId, `/${field}`);
  }

  const problem =
    first === undefined
      ? { message: 'The request does not match its schema.' }
      : describeIssue(request, first);

  const fallback =
    source === undefined
      ? `Run \`tasdiq help ${command.replaceAll('.', ' ')}\` to see what it takes.`
      : `Run \`tasdiq schema print ${COMMAND_REQUEST_SCHEMA_ID}\` to see the fields.`;

  const place = first === undefined ? undefined : toJsonPointer(first.path);

  return new LocalError('cli_usage', problem.message, {
    path: place === undefined || place === '' ? source : `/${place.slice(1)}`,
    hint: problem.hint ?? fallback,
    details: { diagnostics: schemaIssueDiagnostics(issues) },
  });
};

export { invalidRequest };
