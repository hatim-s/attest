import * as Effect from 'effect/Effect';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, resolve } from 'node:path';
import type { Argv } from '@attest/contracts';

const SCRIPT_EXTENSION = /\.(?:[cm]?[jt]sx?|pyw?|rb|sh|bash|zsh|fish|pl|php|lua|ps1)$/iu;

const SCRIPT_INTERPRETER =
  /^(?:node|bun|python(?:\d+(?:\.\d+)?)?|ruby|sh|bash|zsh|fish|perl|php|lua)$/u;

const INLINE_PROGRAM_OPTIONS = new Set(['-c', '-e', '-m', '-p', '--eval', '--print']);

/** Checks an argv path without opening or executing it. */
const isFile = async (path: string): Promise<boolean> =>
  stat(path)
    .then((entry) => entry.isFile())
    .catch(() => false);

/** Checks regular files in the absolute search path used by the native process. */
const executableExists = async (command: string, path: string): Promise<boolean> => {
  const directories = path.split(delimiter).filter(isAbsolute);

  const candidates = isAbsolute(command)
    ? [command]
    : directories.map((directory) => resolve(directory, command));

  for (const candidate of candidates) {
    if (
      (await isFile(candidate)) &&
      (await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      return true;
  }

  return false;
};

/** Resolves project file arguments while leaving literal arguments alone. */
const inspectNativeCommand = Effect.fn('agent.inspectNativeCommand')(function* (
  [executable, ...args]: Argv,
  cwd: string,
) {
  const command = executable.includes('/') ? resolve(cwd, executable) : executable;
  const argumentsList: string[] = [];
  const missingScripts: number[] = [];
  let scriptPosition: number | undefined;
  let inlineProgram = false;

  for (const [index, argument] of args.entries()) {
    const position = index + 1;
    const explicit = argument === '.' || argument === '..' || /^\.\.?\//u.test(argument);
    const resolved = resolve(cwd, argument);

    const file =
      argument.length > 0 &&
      !argument.startsWith('-') &&
      (yield* Effect.promise(() => isFile(resolved)));

    if (file || explicit) argumentsList.push(resolved);
    else argumentsList.push(argument);

    if (INLINE_PROGRAM_OPTIONS.has(argument) && scriptPosition === undefined) {
      inlineProgram = true;
      continue;
    }

    if (argument.startsWith('-') || (inlineProgram && scriptPosition === undefined)) continue;

    scriptPosition ??= position;

    if (!file && SCRIPT_EXTENSION.test(argument)) missingScripts.push(position);
  }

  const argv: Argv = [command, ...argumentsList];

  const missingInterpreterScript =
    SCRIPT_INTERPRETER.test(basename(command)) &&
    scriptPosition !== undefined &&
    missingScripts.includes(scriptPosition)
      ? scriptPosition
      : undefined;

  return { argv, missingScripts, missingInterpreterScript };
});

export { executableExists, inspectNativeCommand };
