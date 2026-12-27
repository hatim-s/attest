import { LocalError, type CallerPath } from '../../errors/index.js';
import { SUGGESTION_LIMIT, didYouMean, findTypos } from '../../internal/find-typos.js';
import { redactTyped } from '@attest/contracts';
import * as Effect from 'effect/Effect';

/** What a lookup error says about each type: its name, and the commands that list and add it. */
const RESOURCE_LOOKUPS = {
  agent: { label: 'Agent', plural: 'agents', list: 'list agents', add: 'agent add' },
  case: {
    label: 'Case',
    plural: 'cases',
    list: 'test case list <test-id>',
    add: 'test case add <test-id>',
  },
  dataset: {
    label: 'Dataset',
    plural: 'datasets',
    list: 'list datasets',
    add: 'test dataset import <test-id> <file> --as <dataset-id>',
  },
  metric: { label: 'Metric', plural: 'metrics', list: 'list metrics', add: 'metric add' },
  run: { label: 'Run', plural: 'runs', list: 'list runs', add: 'eval run --all' },
  test: { label: 'Test', plural: 'tests', list: 'list tests', add: 'test add' },
} as const;

type ResourceType = keyof typeof RESOURCE_LOOKUPS;

type MissingResourceOptions = {
  /** The ids that do exist, when the caller has them at hand. */
  available?: readonly string[];
  /** The request field that named the id; the field with the name of its type when absent. */
  path?: CallerPath;
};

/** Most existing ids an error lists. */
const LISTED_ID_LIMIT = 10;

/** Lists the ids that exist, or says how to add the first one. */
const describeAvailable = (type: ResourceType, available: readonly string[] | undefined) => {
  const { add, list, plural } = RESOURCE_LOOKUPS[type];

  if (available === undefined) return `Run \`attest ${list}\` to inspect available ids.`;

  if (available.length === 0) return `There are no ${plural} yet. Add one with \`attest ${add}\`.`;
  const omitted = available.length - LISTED_ID_LIMIT;
  const rest = omitted > 0 ? `, and ${omitted} more` : '';

  return `Existing ${plural}: ${available.slice(0, LISTED_ID_LIMIT).join(', ')}${rest}.`;
};

/** Builds the one not-found error every command reports for one or more missing ids. */
const missingResources = (
  type: ResourceType,
  ids: readonly string[],
  { available, path }: MissingResourceOptions = {},
): LocalError => {
  const { label, plural } = RESOURCE_LOOKUPS[type];

  const suggestions = [
    ...new Set(ids.flatMap((id) => findTypos(id, available ?? [], (candidate) => candidate))),
  ].slice(0, SUGGESTION_LIMIT);

  const shown = ids.map(redactTyped);
  const named = shown.map((id) => (id === '' ? '""' : id)).join(', ');
  const subject = ids.length === 1 ? `${label} ${named} was` : `The ${plural} ${named} were`;

  return new LocalError('resource_not_found', `${subject} not found.`, {
    path: path ?? `/${type}_id`,
    hint: `${didYouMean(suggestions)}${describeAvailable(type, available)}`,
    details: { missing_ids: shown, suggestions },
  });
};

const missingResource = (
  type: ResourceType,
  id: string,
  options?: MissingResourceOptions,
): LocalError => missingResources(type, [id], options);

/** Finds one resource by id, so every command reports a missing id the same way. */
const findResource = Effect.fn('findResource')(function* <Resource extends { id: string }>(
  type: ResourceType,
  resources: readonly Resource[],
  id: string,
  path?: CallerPath,
) {
  const resource = resources.find((candidate) => candidate.id === id);

  if (resource === undefined) {
    return yield* missingResource(type, id, {
      available: resources.map((candidate) => candidate.id),
      path,
    });
  }

  return resource;
});

type NewIdOptions = {
  hint?: string;
  /** The request field that holds the new id. */
  path?: CallerPath;
};

/** Rejects an add, import or rename whose target id is already taken. */
const assertNewId = Effect.fn('assertNewId')(function* (
  type: ResourceType,
  resources: readonly { id: string }[],
  id: string,
  { hint, path = '/new_id' }: NewIdOptions = {},
) {
  if (resources.some((resource) => resource.id === id)) {
    return yield* new LocalError(
      'project_invalid',
      `${RESOURCE_LOOKUPS[type].label} ${id} already exists.`,
      {
        path,
        hint: hint ?? `Choose a new ${type} id.`,
      },
    );
  }
});

/** Inserts or replaces one complete agent or metric definition without changing references. */
const upsertDefinition = Effect.fn('upsertDefinition')(function* <Resource extends { id: string }>(
  type: 'agent' | 'metric',
  resources: readonly Resource[],
  definition: Resource,
  replace?: boolean,
) {
  if (replace !== true) {
    yield* assertNewId(type, resources, definition.id, {
      hint: `Choose a new ${type} id or pass --replace (replace: true in JSON).`,
      path: `/${type}/id`,
    });
  }

  const index = resources.findIndex(({ id }) => id === definition.id);

  return index < 0 ? [...resources, definition] : resources.with(index, definition);
});

export { assertNewId, findResource, missingResource, missingResources, upsertDefinition };
