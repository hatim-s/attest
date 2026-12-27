import * as Predicate from 'effect/Predicate';

/**
 * Copies a value without the object keys that are set to undefined. JSON leaves those out, but the
 * result schemas reject them. Anything else that is not JSON, such as NaN or a Date, stays as it is
 * so that the schema can object to it.
 */
// BOUNDARY: The caller validates the returned value against its result schema.
const omitUndefined = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(omitUndefined);

  if (!Predicate.isObject(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      entry === undefined ? [] : [[key, omitUndefined(entry)]],
    ),
  );
};

export { omitUndefined };
