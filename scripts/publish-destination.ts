import { spawnSync } from 'node:child_process';

const NPM_REGISTRY = 'https://registry.npmjs.org/';

/** npm sends a scoped package to the registry of its scope and everything else to `registry`. */
const registrySettings = ['registry', '@tasdiq:registry'] as const;

/** Writes a registry address the way npm compares them, with one slash at the end. */
const normalize = (registry: string): string => new URL(registry).href.replace(/\/*$/u, '/');

const isLoopback = (registry: string): boolean =>
  ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(registry).hostname);

/** Reads one npm setting as it applies in a folder, or nothing when it is not set. */
const readSetting = (directory: string, name: string): string | undefined => {
  const result = spawnSync('npm', ['config', 'get', name], { cwd: directory, encoding: 'utf8' });

  if (result.error) throw result.error;

  if (result.status !== 0) throw new Error(`npm config get ${name} failed: ${result.stderr}`);
  const value = result.stdout.trim();

  return value === '' || value === 'undefined' ? undefined : value;
};

/**
 * Decides where a release goes. That is npm, unless the caller names a registry on this machine to
 * rehearse with. Other npm settings are refused instead of overridden, because someone who set them
 * for a rehearsal would otherwise publish to npm by accident.
 */
const resolveDestination = (directory: string, requested: string | undefined): string => {
  if (requested !== undefined) {
    const registry = URL.canParse(requested) ? normalize(requested) : requested;

    if (registry === NPM_REGISTRY) return resolveDestination(directory, undefined);

    if (!URL.canParse(requested) || !isLoopback(requested))
      throw new Error(
        `A release goes to ${NPM_REGISTRY}. --registry can only name a registry on this machine, such as http://127.0.0.1:4873/, to rehearse with.`,
      );

    return registry;
  }

  for (const name of registrySettings) {
    const value = readSetting(directory, name);

    if (value !== undefined && normalize(value) !== NPM_REGISTRY)
      throw new Error(
        `npm is set to use ${value} for ${name}, but a release goes to ${NPM_REGISTRY}. Remove that setting${isLoopback(value) ? `, or pass --registry ${value} to rehearse` : ''}.`,
      );
  }

  return NPM_REGISTRY;
};

/** Where a release runs npm, and the one registry that every npm command uses. */
type Target = { directory: string; registry: string };

/**
 * Runs an npm command for a release. This is the only place that does, so that each command goes to
 * the same registry, whatever npm's settings say about the scope.
 */
const runNpm = (
  { directory, registry }: Target,
  arguments_: readonly string[],
  stdio: 'inherit' | 'pipe' = 'pipe',
) =>
  spawnSync('npm', [...arguments_, ...registrySettings.map((name) => `--${name}=${registry}`)], {
    cwd: directory,
    encoding: 'utf8',
    stdio,
  });

export { NPM_REGISTRY, resolveDestination, runNpm, type Target };
