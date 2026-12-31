import * as Schema from 'effect/Schema';
import { parseWithSchema, stripStruct, type JsonValue } from '@tasdiq/contracts';
import { toTerminalLine } from '../commands/shared/terminal-text.js';

const uploadListsSchema = stripStruct({
  changed_files: Schema.Array(Schema.String),
  removed_files: Schema.Array(Schema.String),
  metric_builds: Schema.Array(
    stripStruct({
      script: Schema.String,
      bytes: Schema.Finite,
      files: Schema.Array(Schema.String),
      packages: Schema.Array(Schema.String),
    }),
  ),
});

const conflictListSchema = stripStruct({ conflicts: Schema.Array(Schema.String) });

/** Renders one titled list, or nothing when it is empty. */
const titledList = (title: string, entries: readonly string[]): string[] =>
  entries.length === 0
    ? []
    : [`${title}:`, ...entries.map((entry) => `  ${toTerminalLine(entry)}`)];

/**
 * Renders the files that a user has to look at before a cloud push or after a refused pull. Unlike
 * diagnostics, these lists are never shortened: a file that is missing here is one that the user
 * confirms without knowing.
 */
const renderFileLists = (details: JsonValue | undefined): string[] => {
  const conflicts = parseWithSchema(conflictListSchema, details);

  if (conflicts.ok) return titledList('Files with local changes', conflicts.value.conflicts);
  const upload = parseWithSchema(uploadListsSchema, details);

  if (!upload.ok) return [];

  return [
    ...titledList('New or changed files', upload.value.changed_files),
    ...titledList('Files that are no longer uploaded', upload.value.removed_files),
    ...upload.value.metric_builds.flatMap(({ script, bytes, files, packages }) =>
      titledList(
        `New or changed build of ${toTerminalLine(script)} (${Math.ceil(bytes / 1024)} KiB)`,
        [...files, ...packages.map((name) => `package ${name}`)],
      ),
    ),
  ];
};

export { renderFileLists };
