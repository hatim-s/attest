import { LocalError } from '@tasdiq/local';
import { describe, expect, it } from 'vitest';
import { renderCliError, serializeCliError } from '../cli-error.js';

/** Renders an error the way a user sees it. */
const render = (error: LocalError): string[] =>
  renderCliError(serializeCliError(error).error).split('\n');

describe('files that a user has to look at', () => {
  it('names every file and package before a cloud push, however many there are', () => {
    const files = Array.from({ length: 40 }, (_, index) => `tasdiq/metrics/code/file${index}.ts`);

    const lines = render(
      new LocalError('cli_usage', 'Confirm the upload.', {
        details: {
          changed_files: files,
          removed_files: ['tasdiq/tests/old.json'],
          metric_builds: files.map((script, index) => ({
            script,
            bytes: 2_000,
            files: [script, `../shared/linked${index}.ts`],
            packages: [`package${index}`],
          })),
        },
      }),
    );

    for (const [index, file] of files.entries()) {
      expect(lines).toContain(`  ${file}`);
      expect(lines).toContain(`New or changed build of ${file} (2 KiB):`);
      expect(lines).toContain(`  ../shared/linked${index}.ts`);
      expect(lines).toContain(`  package package${index}`);
    }

    expect(lines).toContain('  tasdiq/tests/old.json');
  });

  it('names every file that a pull would overwrite', () => {
    const conflicts = Array.from({ length: 12 }, (_, index) => `tasdiq/tests/test${index}.json`);

    const lines = render(
      new LocalError('project_changed', 'Cloud pull would overwrite local changes.', {
        details: { conflicts },
        hint: 'Keep a copy first.',
      }),
    );

    expect(lines).toEqual([
      'project_changed: Cloud pull would overwrite local changes.',
      'Files with local changes:',
      ...conflicts.map((path) => `  ${path}`),
      'Hint: Keep a copy first.',
    ]);
  });
});
