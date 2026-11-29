import {
  importConflictPolicySchema,
  importDedupePolicySchema,
  importFormatSchema,
  importSyncPolicySchema,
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
  'CSV mapping sources are exact header names; JSON and JSONL mapping sources are RFC 6901 pointers.',
  'sync defaults to append and on-conflict defaults to error.',
  'upsert requires an explicit mapped id or --key source.',
];

/** Help defaults local applies when the import policy leaves them out. */
const IMPORT_OPTION_HELP = {
  'on-conflict': { default: 'error' },
  sync: { default: 'append' },
};

/** Adds the mutation options plus the CSV, JSON, and JSONL import policy flags. */
const addImportOptions = (command: Command): Command =>
  addMutationOptions(command)
    .addOption(
      new Option('--format <format>', 'stdin or explicit import format').choices(
        importFormatSchema.literals,
      ),
    )
    .option('--map <destination=source>', 'explicit field mapping; repeatable', collect)
    .option('--parse-json <source>', 'parse one structured CSV column as JSON; repeatable', collect)
    .option('--records-pointer <pointer>', 'RFC 6901 pointer to a JSON records array')
    .option('--key <source>', 'stable source key for incremental imports')
    .addOption(
      new Option('--dedupe <basis>', 'within-import dedupe basis').choices(
        importDedupePolicySchema.literals,
      ),
    )
    .addOption(
      new Option('--on-conflict <policy>', 'existing-case conflict policy').choices(
        importConflictPolicySchema.literals,
      ),
    )
    .addOption(
      new Option('--sync <policy>', 'incremental import policy').choices(
        importSyncPolicySchema.literals,
      ),
    );

/** Splits one `destination=source` mapping at its first equals sign. */
const parseMapping = (value: string): DatasetImportMapping => {
  const separator = value.indexOf('=');

  if (separator <= 0 || separator === value.length - 1) {
    throw new AttestCliError('cli_usage', 'Import mappings must use destination=source.', {
      path: '--map',
      hint: 'For example, pass --map input.question=prompt.',
    });
  }

  return { destination: value.slice(0, separator), source: value.slice(separator + 1) };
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
  IMPORT_OPTION_HELP,
  addImportOptions,
  importRequestFields,
  type ImportCliOptions,
};
