import {
  datasetImportDestinationSchema,
  importConflictPolicySchema,
  importDedupePolicySchema,
  importFormatSchema,
  importSyncPolicySchema,
  parseWithSchema,
  type CommandRequest,
  type DatasetImportMapping,
} from '@attest/contracts';
import { Option, type Command } from 'commander';

import { AttestCliError } from '../../../errors/cli-error.js';
import { addMutationOptions, collect, type MutationCliOptions } from '../../shared/cli-options.js';

type ImportPolicy = Extract<CommandRequest, { command: 'test.case.import' }>['import'];

type ImportCliOptions = MutationCliOptions & {
  dedupe?: ImportPolicy['dedupe'];
  format?: ImportPolicy['format'];
  key?: string;
  map?: string[];
  onConflict?: ImportPolicy['on_conflict'];
  parseJson?: string[];
  recordsPointer?: string;
  sync?: ImportPolicy['sync'];
};

/** Import rules shown in both case and dataset command help. */
const IMPORT_CONSTRAINTS = [
  'A CSV with an `input` column needs no --map; `id`, `expected`, `folder` and `tags` columns map too.',
  'CSV mapping sources are exact header names; JSON and JSONL mapping sources are RFC 6901 pointers.',
  'upsert requires an explicit mapped id or --key source.',
];

/** Adds the flags that say how to read a CSV, JSON or JSONL source. */
const addImportSourceOptions = (command: Command): Command =>
  command
    .addOption(
      new Option('--format <format>', 'format of the source (default: its file extension)').choices(
        importFormatSchema.literals,
      ),
    )
    .option(
      '--map <destination=source>',
      'case field to fill from a source field; repeatable',
      collect,
    )
    .option('--parse-json <source>', 'CSV column that holds JSON; repeatable', collect)
    .option('--records-pointer <pointer>', 'RFC 6901 pointer to a JSON records array');

/** Adds the mutation options, the source flags and the policy for cases that already exist. */
const addImportOptions = (command: Command): Command =>
  addImportSourceOptions(addMutationOptions(command))
    .option('--key <source>', 'stable source key for incremental imports')
    .addOption(
      new Option('--dedupe <basis>', 'within-import dedupe basis').choices(
        importDedupePolicySchema.literals,
      ),
    )
    .addOption(
      new Option(
        '--on-conflict <policy>',
        'what to do when a case id exists (default: error)',
      ).choices(importConflictPolicySchema.literals),
    )
    .addOption(
      new Option(
        '--sync <policy>',
        'which cases an import may add or change (default: append)',
      ).choices(importSyncPolicySchema.literals),
    );

const isDestination = (field: string): boolean =>
  parseWithSchema(datasetImportDestinationSchema, field).ok;

/** Splits one `destination=source` mapping at its first equals sign and checks the case field. */
const parseMapping = (value: string): DatasetImportMapping => {
  const separator = value.indexOf('=');

  if (separator <= 0 || separator === value.length - 1) {
    throw new AttestCliError('cli_usage', 'Import mappings must use destination=source.', {
      path: '--map',
      hint: 'For example, pass --map input.question=prompt.',
    });
  }

  const destination = value.slice(0, separator);
  const source = value.slice(separator + 1);

  if (!isDestination(destination)) {
    throw new AttestCliError('cli_usage', `${destination} is not a case field.`, {
      path: '--map',
      hint: isDestination(source)
        ? `The case field comes first. Write --map ${source}=${destination}.`
        : 'Write --map <case field>=<source>. Case fields: id, input, expected, params.<name>, story, tags, folder, metric_overrides.',
    });
  }

  return { destination, source };
};

/** Maps the import flags onto the request's `import` policy. */
const importRequestFields = (options: ImportCliOptions): ImportPolicy => {
  let policy: ImportPolicy = {};

  if (options.format !== undefined) policy = { ...policy, format: options.format };

  if (options.map !== undefined) policy = { ...policy, mapping: options.map.map(parseMapping) };

  if (options.parseJson !== undefined) policy = { ...policy, parse_json: options.parseJson };

  if (options.recordsPointer !== undefined)
    policy = { ...policy, records_pointer: options.recordsPointer };

  if (options.key !== undefined) policy = { ...policy, key: options.key };

  if (options.dedupe !== undefined) policy = { ...policy, dedupe: options.dedupe };

  if (options.onConflict !== undefined) policy = { ...policy, on_conflict: options.onConflict };

  if (options.sync !== undefined) policy = { ...policy, sync: options.sync };

  return policy;
};

export {
  IMPORT_CONSTRAINTS,
  addImportOptions,
  addImportSourceOptions,
  importRequestFields,
  type ImportCliOptions,
};
