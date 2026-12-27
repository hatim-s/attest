import * as Effect from 'effect/Effect';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { basename, delimiter, extname, isAbsolute, resolve } from 'node:path';
import type { Argv } from '@tasdiq/contracts';

const SCRIPT_INTERPRETER =
  /^(?:node|bun|python(?:\d+(?:\.\d+)?)?|ruby|sh|bash|zsh|fish|perl|php|lua)$/u;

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

/** Resolves explicit project paths and detects a missing first script for known interpreters. */
const inspectNativeCommand = Effect.fn('agent.inspectNativeCommand')(function* (
  [executable, ...args]: Argv,
  projectRoot: string,
  authoredCwd?: string,
) {
  const resolveArgument = Effect.fn('agent.resolveNativeArgument')(function* (argument: string) {
    if (argument.includes('{{')) return argument;

    if (argument.startsWith('./') || argument.startsWith('../'))
      return resolve(projectRoot, argument);

    if (
      authoredCwd !== undefined ||
      isAbsolute(argument) ||
      argument.startsWith('-') ||
      (!argument.includes('/') && extname(argument) === '')
    )
      return argument;

    const projectPath = resolve(projectRoot, argument);

    return (yield* Effect.promise(() => isFile(projectPath))) ? projectPath : argument;
  });

  const command = yield* resolveArgument(executable);
  const argv: Argv = [command, ...(yield* Effect.forEach(args, resolveArgument))];
  const first = argv[1];
  let missingScript: string | undefined;

  if (
    SCRIPT_INTERPRETER.test(basename(command)) &&
    first &&
    !first.startsWith('-') &&
    !first.includes('{{')
  ) {
    const path = resolve(authoredCwd ?? projectRoot, first);

    if (!(yield* Effect.promise(() => isFile(path)))) missingScript = path;
  }

  return { argv, missingScript };
});

export { executableExists, inspectNativeCommand };
