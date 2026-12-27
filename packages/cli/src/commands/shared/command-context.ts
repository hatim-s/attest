import type * as Effect from 'effect/Effect';
import type { CliExitCode } from '@tasdiq/contracts';
import type { EvalApplication, CancellationRegistry } from '@tasdiq/local/application';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { Command } from 'commander';
import type * as CloudAdapter from '@tasdiq/local/cloud';
import type * as EvalAdapter from '@tasdiq/local/eval';

import type { CliInteraction } from './cli-interaction.js';
import type { CliCommandFailure, SerializedCliFailure } from '../../errors/cli-error.js';

type CliIo = {
  error: (message: string) => void;
  output: (message: string) => void;
  progress?: (message: string) => Promise<void>;
};

/** Host-owned service overrides retain the local adapters' real contracts. */
type CliServices = {
  cloud?: Partial<
    Pick<
      typeof CloudAdapter,
      | 'authenticatedCloudClient'
      | 'pushCloudProject'
      | 'resolveCloudProject'
      | 'runCloud'
      | 'uploadCloudRun'
      | 'resolveCloudUploadProject'
      | 'createCloudProjectToken'
      | 'listCloudProjectTokens'
      | 'revokeCloudProjectToken'
    >
  >;
  eval?: Partial<Pick<typeof EvalAdapter, 'runConfiguration' | 'cancelConfiguration'>>;
};

/**
 * A native command program. It returns an exit code only when it already published its own
 * terminal result, such as an eval whose verdict failed its gate; otherwise the exit code is 0.
 */
type CommandProgram = Effect.Effect<
  CliExitCode | void,
  CliCommandFailure,
  EvalApplication | CancellationRegistry
>;

/** What every command registration needs: the root program, terminal I/O, and invocation facts. */
type CommandContext = {
  /** Selects the native command program executed by the application root. */
  submit: (
    program: CommandProgram,
    /** Owners join their work; shutdown preserves failures, owned maps post-signal failures. */
    options?: { cancellation: 'owned' | 'shutdown'; cancellationMessage?: string },
  ) => void;
  /** Publishes the terminal result after resources close and returns its selected exit code. */
  complete: (publish: (failure?: SerializedCliFailure) => number) => void;
  argv: readonly string[];
  /** Process cancellation shared by prompts and native command operations. */
  signal: AbortSignal;
  /** Gives the signal handler the id of the run currently being consumed. */
  setActiveRun: (runId: string | undefined) => void;
  /** Cloud credentials file under the Tasdiq home, resolved once per invocation. */
  credentialPath: string;
  services?: CliServices;
  interaction: CliInteraction;
  io: CliIo;
  program: Command;
  /** Global project registry file under the Tasdiq home, resolved once per invocation. */
  registryPath: string;
  workingDirectory: string;
};

type TasdiqHomeInputs = {
  tasdiqHome: string | undefined;
  homeDirectory: string;
  workingDirectory: string;
};

/**
 * Resolves symbolic links in the longest existing prefix of `path` and appends the rest, so an
 * `TASDIQ_HOME` that does not exist yet still resolves. Any failure moves up one level: a path
 * that is really unusable fails later in the registry or credential call, with its own error.
 */
const realpathOfExistingPrefix = async (path: string): Promise<string> => {
  const parent = dirname(path);

  try {
    return await realpath(path);
  } catch {
    return parent === path ? path : join(await realpathOfExistingPrefix(parent), basename(path));
  }
};

/**
 * Finds the per-user files. `TASDIQ_HOME` replaces `~/.tasdiq` and is resolved through symbolic
 * links here, once: the user chose that path. The default `~/.tasdiq` is not resolved, so the
 * library's symlink check still rejects a link planted there.
 */
const resolveTasdiqPaths = async ({
  tasdiqHome,
  homeDirectory,
  workingDirectory,
}: TasdiqHomeInputs): Promise<Pick<CommandContext, 'credentialPath' | 'registryPath'>> => {
  const home =
    tasdiqHome === undefined || tasdiqHome === ''
      ? join(homeDirectory, '.tasdiq')
      : await realpathOfExistingPrefix(resolve(workingDirectory, tasdiqHome));

  return {
    registryPath: join(home, 'projects.json'),
    credentialPath: join(home, 'cloud', 'credentials.json'),
  };
};

export {
  resolveTasdiqPaths,
  type CliIo,
  type CliServices,
  type CommandContext,
  type CommandProgram,
};
