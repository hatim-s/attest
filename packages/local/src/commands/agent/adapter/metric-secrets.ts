import * as Effect from 'effect/Effect';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, resolve } from 'node:path';
import type { HttpHeaderValue, SecretReference } from '@attest/contracts';
import { AgentInvocationError, boundSecretValues } from '@attest/executor/invoke';
import { anchoredCall, openAnchored } from '../../../internal/open-anchored.js';
import { isLiteralTemplateValue } from '../../../internal/template-value.js';
import { isProjectPath } from '../../../project/project-path.js';
import { MetricCleanupError, withRelease } from './metric-operation.js';

/** Names the variable or file to repair. A second attempt would fail the same way. */
const missingSecret = (message: string, options?: ErrorOptions): AgentInvocationError =>
  new AgentInvocationError('missing_credentials', message, { ...options, retryable: false });

type ReadSecretOptions = {
  /**
   * Also reads a file that other users can open. Only a caller that hides the value may ask for it,
   * because an agent, a metric or a hook can read such a file by itself.
   */
  allowSharedFile?: boolean;
};

/** Reads a secret reference at invocation time. A failure names its variable or file, never a value. */
const readSecretReference = (
  reference: SecretReference,
  projectRoot: string,
  { allowSharedFile = false }: ReadSecretOptions = {},
): Effect.Effect<string, AgentInvocationError> =>
  Effect.gen(function* () {
    if ('from_env' in reference) {
      const value = process.env[reference.from_env];

      if (value === undefined)
        return yield* missingSecret(
          `${reference.from_env} is not set. Set it in the environment that runs Attest.`,
        );

      return value;
    }

    const file = reference.from_file;
    const candidate = resolve(projectRoot, file);

    if (!isProjectPath(projectRoot, candidate))
      return yield* missingSecret(`The secret file ${file} is outside the project.`);

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const opened = yield* openAnchored(candidate, { kind: 'file', root: projectRoot });

        return yield* withRelease(
          restore(
            Effect.gen(function* () {
              if (!allowSharedFile && (opened.identity.mode & 0o077n) !== 0n)
                return yield* missingSecret(
                  `Other users can open the secret file ${file}. Make it private, for example with chmod 600.`,
                );

              return yield* anchoredCall('readFile', opened.path, () =>
                opened.handle.readFile('utf8'),
              );
            }),
          ),
          anchoredCall('close', opened.path, () => opened.handle.close()),
        );
      }),
    ).pipe(
      Effect.mapError((error) =>
        error instanceof AgentInvocationError
          ? error
          : missingSecret(
              `The secret file ${file} could not be read. It must be a regular file in the project.`,
              // The cleanup error also carries the value that was read, so only its Cause goes on.
              { cause: error instanceof MetricCleanupError ? error.cleanupCause : error },
            ),
      ),
    );
  });

/** The text a reference puts in its header, query value or variable. */
const referenceText = (reference: Exclude<HttpHeaderValue, string>, secret: string): string =>
  'scheme' in reference ? `Bearer ${secret}` : secret;

/** Lists what to hide once a reference was read: the text sent, its credential and the bare value. */
const referenceSecretValues = (
  reference: Exclude<HttpHeaderValue, string>,
  secret: string,
): string[] => [...new Set([...boundSecretValues(referenceText(reference, secret)), secret])];

/** Builds the minimum safe inherited environment used by the hardened native CLI invoker. */
const createBaseEnvironment = () => ({
  PATH: (process.env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter),
  LC_ALL: 'C',
  TMPDIR: tmpdir(),
});

type ResolvedProcessEnvironment = {
  env: Record<string, string>;
  /** Only the authored variables, for a sandbox that must not inherit the host base. */
  variables: Record<string, string>;
  secrets: string[];
};

/**
 * Builds a child process environment from the hardened base, authored settings and secret
 * references read at invocation time. Returns the secret values too so every evidence path can
 * redact them. A setting is not a secret, so it stays readable in evidence.
 */
const resolveProcessEnvironment = (
  environment: Readonly<Record<string, string | SecretReference>> | undefined,
  projectRoot: string,
): Effect.Effect<ResolvedProcessEnvironment, AgentInvocationError> =>
  Effect.gen(function* () {
    const variables: ResolvedProcessEnvironment['variables'] = {};
    const secrets: string[] = [];

    for (const [name, authored] of Object.entries(environment ?? {})) {
      if (isLiteralTemplateValue(authored)) {
        variables[name] = authored;
        continue;
      }

      const value = yield* readSecretReference(authored, projectRoot);
      variables[name] = value;
      secrets.push(...referenceSecretValues(authored, value));
    }

    return { env: { ...createBaseEnvironment(), ...variables }, variables, secrets };
  });

type ResolvedRequestSecrets = {
  headers: Record<string, string>;
  query: Record<string, string>;
  secrets: string[];
};

/** Resolves one request template's secret references without changing the authored resource. */
const resolveHttpSecrets = (
  request: {
    headers?: Record<string, HttpHeaderValue>;
    query?: Record<string, string | SecretReference>;
  },
  projectRoot: string,
): Effect.Effect<ResolvedRequestSecrets, AgentInvocationError> =>
  Effect.gen(function* () {
    const resolveValues = (
      values: Record<string, HttpHeaderValue> | undefined,
      secrets: string[],
    ): Effect.Effect<Record<string, string>, AgentInvocationError> =>
      Effect.gen(function* () {
        const resolved: Record<string, string> = {};

        for (const [name, value] of Object.entries(values ?? {})) {
          if (isLiteralTemplateValue(value)) {
            resolved[name] = value;
            continue;
          }

          const secret = yield* readSecretReference(value, projectRoot);
          resolved[name] = referenceText(value, secret);
          secrets.push(...referenceSecretValues(value, secret));
        }

        return resolved;
      });

    const secrets: string[] = [];
    const headers = yield* resolveValues(request.headers, secrets);
    const query = yield* resolveValues(request.query, secrets);

    return { headers, query, secrets };
  });

export {
  createBaseEnvironment,
  readSecretReference,
  referenceSecretValues,
  resolveHttpSecrets,
  resolveProcessEnvironment,
};
