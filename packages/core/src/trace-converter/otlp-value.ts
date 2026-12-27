import { looseStruct, parseWithSchema, type JsonValue } from '@attest/contracts';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';

const scalarSchema = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);

type AttributeValue = typeof scalarSchema.Type;

// Unsafe OTLP integers stay strings so no digits are lost.
const intValueSchema = Schema.Union([
  Schema.Finite.check(Schema.makeFilter(Number.isSafeInteger)),
  Schema.String.check(Schema.isPattern(/^-?\d+$/)).pipe(
    Schema.decodeTo(Schema.Union([Schema.String, Schema.Finite]), {
      decode: SchemaGetter.transform((value) =>
        Number.isSafeInteger(Number(value)) ? Number(value) : value,
      ),
      encode: SchemaGetter.transform(String),
    }),
  ),
]);

/** Decodes the scalar variants of the OTLP AnyValue union. */
const anyValueSchema = Schema.Union([
  looseStruct({ stringValue: Schema.String }).pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform((v) => v.stringValue),
      encode: SchemaGetter.transform((v) => ({ stringValue: v })),
    }),
  ),
  looseStruct({ boolValue: Schema.Boolean }).pipe(
    Schema.decodeTo(Schema.Boolean, {
      decode: SchemaGetter.transform((v) => v.boolValue),
      encode: SchemaGetter.transform((v) => ({ boolValue: v })),
    }),
  ),
  looseStruct({ doubleValue: Schema.Finite }).pipe(
    Schema.decodeTo(Schema.Finite, {
      decode: SchemaGetter.transform((v) => v.doubleValue),
      encode: SchemaGetter.transform((v) => ({ doubleValue: v })),
    }),
  ),
  looseStruct({ intValue: intValueSchema }).pipe(
    Schema.decodeTo(Schema.Union([Schema.String, Schema.Finite]), {
      decode: SchemaGetter.transform((v) => v.intValue),
      encode: SchemaGetter.transform((v) => ({ intValue: v })),
    }),
  ),
  looseStruct({ bytesValue: Schema.String }).pipe(
    Schema.decodeTo(Schema.String, {
      decode: SchemaGetter.transform((v) => v.bytesValue),
      encode: SchemaGetter.transform((v) => ({ bytesValue: v })),
    }),
  ),
]);

const keyValueSchema = looseStruct({ key: Schema.String, value: Schema.Unknown });

const arrayValueSchema = looseStruct({
  arrayValue: looseStruct({ values: Schema.optional(Schema.Array(Schema.Unknown)) }),
});

const kvlistValueSchema = looseStruct({
  kvlistValue: looseStruct({ values: Schema.optional(Schema.Array(keyValueSchema)) }),
});

/** Recursively decodes OTLP arrays and key-value lists alongside scalar AnyValue variants. */
// BOUNDARY: AnyValue variants are schema-decoded before accessing their contents.
const decodeValue = (value: unknown): JsonValue | undefined => {
  const scalar = parseWithSchema(anyValueSchema, value);

  if (scalar.ok) return scalar.value;
  const array = parseWithSchema(arrayValueSchema, value);

  if (array.ok) {
    const items: JsonValue[] = [];

    for (const item of array.value.arrayValue.values ?? []) {
      const decoded = decodeValue(item);

      if (decoded === undefined) return undefined;
      items.push(decoded);
    }

    return items;
  }

  const list = parseWithSchema(kvlistValueSchema, value);

  if (!list.ok) return undefined;
  const entries: [string, JsonValue][] = [];

  for (const entry of list.value.kvlistValue.values ?? []) {
    const decoded = decodeValue(entry.value);

    if (decoded === undefined) return undefined;
    entries.push([entry.key, decoded]);
  }

  return Object.fromEntries(entries);
};

/** Preserves structured values as JSON text in scalar Attest attributes. */
// BOUNDARY: Untrusted OTLP attributes are checked as an array, then each entry is decoded.
const decodeAttributes = (
  raw: unknown,
  onDrop: (key?: string) => void,
): Record<string, AttributeValue> => {
  if (raw === undefined) return {};
  const array = parseWithSchema(Schema.Array(Schema.Unknown), raw);

  if (!array.ok) {
    onDrop();

    return {};
  }

  const entries: [string, AttributeValue][] = [];

  for (const entry of array.value) {
    const parsed = parseWithSchema(keyValueSchema, entry);
    const value = parsed.ok ? decodeValue(parsed.value.value) : undefined;

    if (value === undefined) {
      onDrop(parsed.ok ? parsed.value.key : undefined);

      continue;
    }

    if (parsed.ok) {
      const scalar = parseWithSchema(scalarSchema, value);

      entries.push([parsed.value.key, scalar.ok ? scalar.value : JSON.stringify(value)]);
    }
  }

  return Object.fromEntries(entries);
};

export { decodeAttributes, type AttributeValue };
