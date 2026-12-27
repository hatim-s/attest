import * as Predicate from 'effect/Predicate';

// BOUNDARY: Command results are checked by the result schemas after this copy, never read from it.
type UncheckedRecord = Record<string, unknown>;

const isPlainObject = (value: unknown): value is UncheckedRecord =>
  Predicate.isObject(value) && Object.getPrototypeOf(value) === Object.prototype;

const omitInList = (list: readonly unknown[]): unknown[] =>
  list.map((entry) => {
    if (Array.isArray(entry)) return omitInList(entry);

    return isPlainObject(entry) ? omitUndefined(entry) : entry;
  });

/**
 * Copies an object without the keys that are set to undefined, at every depth. JSON leaves those
 * out, but the result schemas reject them. Anything else that is not JSON, such as NaN or a Date,
 * stays as it is so that the schema can object to it.
 */
const omitUndefined = (record: UncheckedRecord): UncheckedRecord => {
  const defined = Object.entries(record).filter(([, entry]) => entry !== undefined);
  const entries = omitInList(defined.map(([, entry]) => entry));

  return Object.fromEntries(defined.map(([key], index) => [key, entries[index]]));
};

export { omitUndefined };
