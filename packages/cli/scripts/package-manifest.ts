import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isJsonValue, type JsonValue } from '../../contracts/src/index.js';

type JsonRecord = { [key: string]: JsonValue };

/** The package.json fields the bundle script reads from workspace and third-party packages. */
type PackageManifest = {
  name: string;
  version: string;
  /** One SPDX expression; the deprecated object and `licenses` array forms are folded in. */
  license: string | undefined;
  homepage: string | undefined;
  /** Each export subpath with its ESM target. */
  exports: Record<string, string>;
  dependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
};

const isString = (value: JsonValue | undefined): value is string => typeof value === 'string';

const isRecord = (value: JsonValue | undefined): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const stringRecord = (value: JsonValue | undefined): Record<string, string> =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).flatMap(([key, entry]) => (isString(entry) ? [[key, entry]] : [])),
      )
    : {};

/** Reads `license`, an old `{ type }` object, or an old `licenses` array as one expression. */
const declaredLicense = (value: JsonRecord): string | undefined => {
  const { license, licenses } = value;

  if (isString(license) && license.trim() !== '') return license.trim();

  if (isRecord(license) && isString(license.type)) return license.type;

  if (!Array.isArray(licenses)) return undefined;

  const types = licenses.flatMap((entry) =>
    isRecord(entry) && isString(entry.type) ? [entry.type] : [],
  );

  return types.length > 0 ? types.join(' OR ') : undefined;
};

/** A string export target, or the `import` target of a conditional export. */
const exportTargets = (value: JsonValue | undefined): Record<string, string> => {
  if (!isRecord(value)) return {};

  return Object.fromEntries(
    Object.entries(value).flatMap(([subpath, target]) => {
      if (isString(target)) return [[subpath, target]];

      return isRecord(target) && isString(target.import) ? [[subpath, target.import]] : [];
    }),
  );
};

/** Parses one package.json; only `name` is required, since third-party manifests vary. */
const readPackageManifest = async (directory: string): Promise<PackageManifest> => {
  const value: unknown = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  assert(isJsonValue(value) && isRecord(value), `Expected a package manifest in ${directory}.`);
  assert(isString(value.name), `Expected a package name in ${directory}.`);

  return {
    name: value.name,
    version: isString(value.version) ? value.version : '0.0.0',
    license: declaredLicense(value),
    homepage: isString(value.homepage) ? value.homepage : undefined,
    exports: exportTargets(value.exports),
    dependencies: stringRecord(value.dependencies),
    optionalDependencies: stringRecord(value.optionalDependencies),
  };
};

/** Parses an emitted source map down to the fields the script rewrites. */
const parseSourceMap = (source: string): JsonRecord & { sources: string[] } => {
  const value: unknown = JSON.parse(source);
  assert(isJsonValue(value) && isRecord(value), 'Expected a source map.');
  const { sources } = value;
  assert(Array.isArray(sources) && sources.every(isString), 'Expected source map sources.');

  return { ...value, sources };
};

export { parseSourceMap, readPackageManifest, type PackageManifest };
