import * as publication from '../manifest-publish.js';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Deferred from 'effect/Deferred';
import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashCanonicalContent } from '@tasdiq/core';
import { AnchoredFileFailure } from '../../../internal/open-anchored.js';
import { ProjectLoadError } from '../../../project/project-errors.js';
import { LocalError } from '../../../errors/index.js';
import * as loader from '../../../project/project-loader/index.js';
import { valueFromExit } from '../../../internal/effect-exit.js';
import { runProjectInitCommand } from '../project-init-command.js';

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

/** Creates an isolated init target with a private registry path. */
const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tasdiq-init-native-')));
  directories.push(root);

  return {
    directory: 'project',
    interactive: false,
    readStdin: () => Promise.resolve(''),
    registryPath: join(root, 'registry', 'projects.json'),
    workingDirectory: root,
  };
};

describe('native project initialization', () => {
  it('keeps the verified manifest on registry failure, preserving its code', async () => {
    const options = await fixture();
    await Effect.runPromise(runProjectInitCommand({ ...options, directory: 'control' }));
    expect(await readFile(options.registryPath, 'utf8')).toContain('control');
    await writeFile(join(options.workingDirectory, 'blocked'), 'not a directory');

    const failure = await Effect.runPromise(
      Effect.flip(
        runProjectInitCommand({
          ...options,
          directory: 'space root',
          registryPath: join(options.workingDirectory, 'blocked', 'projects.json'),
        }),
      ),
    );

    if (!(failure instanceof LocalError)) throw failure;
    expect(failure.code).toBe('registry_write_failed');
    expect(failure.hint).toMatch(/tasdiq project register '.*space root'/u);
    await expect(
      readFile(join(options.workingDirectory, 'space root', 'tasdiq.project.json'), 'utf8'),
    ).resolves.toContain('tasdiq.project');
  });

  it('B1 preserves the base recovery error when rollback cannot remove changed bytes', async () => {
    const options = await fixture();
    const path = join(options.workingDirectory, 'project', 'tasdiq.project.json');
    const primary = new ProjectLoadError('project_invalid', 'Verification failed.', []);
    vi.spyOn(loader, 'loadProject').mockImplementation(() =>
      Effect.andThen(
        Effect.promise(() => writeFile(path, '{"changed":true}')),
        Effect.fail(primary),
      ),
    );

    const error = await Effect.runPromiseExit(runProjectInitCommand(options))
      .then(valueFromExit)
      .catch((cause: unknown) => cause);

    expect(error).toMatchObject(
      new LocalError(
        'project_recovery_required',
        'Initialization failed and the published manifest could not be rolled back.',
        { file: path, hint: 'Preserve the manifest and reconcile it before retrying.' },
      ),
    );

    if (!(error instanceof LocalError) || !Cause.isCause(error.cause))
      throw new Error('Expected the primary and rollback Causes.');
    expect(
      error.cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error === primary),
    ).toBe(true);
    expect(await readFile(path, 'utf8')).toBe('{"changed":true}');
  });

  it('B2 preserves the complete base init envelope for a non-LocalError load failure', async () => {
    const options = await fixture();
    const root = join(options.workingDirectory, 'project');
    let stagedHash = '';
    vi.spyOn(loader, 'loadProject').mockImplementation(() =>
      Effect.andThen(
        Effect.promise(async () => {
          stagedHash = hashCanonicalContent(
            await readFile(join(root, 'tasdiq.project.json'), 'utf8'),
          );
        }),
        Effect.fail(
          new AnchoredFileFailure({
            operation: 'open',
            path: root,
            code: 'EIO',
            cause: new Error('private path'),
          }),
        ),
      ),
    );

    const error = await Effect.runPromiseExit(runProjectInitCommand(options))
      .then(valueFromExit)
      .catch((cause: unknown) => cause);

    expect(error).toMatchObject(
      new LocalError('init_failed', 'Could not initialize the Tasdiq project.', {
        file: root,
        hint: 'Check the target permissions and retry in an uninitialized directory.',
        details: { staged_content_hash: stagedHash },
      }),
    );
    expect(stagedHash).not.toBe('');
    expect(await readdir(options.workingDirectory)).toEqual([]);
  });

  it('rolls back a publication defect and keeps it a defect', async () => {
    const options = await fixture();
    const defect = new Error('private module defect');
    vi.spyOn(publication, 'publishProjectManifest').mockReturnValue(Effect.die(defect));

    const exit = await Effect.runPromiseExit(runProjectInitCommand(options));

    if (Exit.isSuccess(exit)) throw new Error('Expected the publication defect.');
    expect(exit.cause.reasons.some((reason) => Cause.isFailReason(reason))).toBe(false);
    expect(
      exit.cause.reasons.some((reason) => Cause.isDieReason(reason) && reason.defect === defect),
    ).toBe(true);
    expect(await readdir(options.workingDirectory)).toEqual([]);
  });

  it('keeps a failed prompt as a defect for generic CLI serialization', async () => {
    const options = await fixture();
    const failure = new Error('private prompt failure');

    const exit = await Effect.runPromiseExit(
      runProjectInitCommand({ ...options, interactive: true, prompt: () => Effect.die(failure) }),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure);
  });

  it('rolls back on interruption during verification without registering', async () => {
    const options = await fixture();
    const entered = Deferred.makeUnsafe<void>();
    vi.spyOn(loader, 'loadProject').mockImplementation(() =>
      Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runProjectInitCommand(options));
        yield* Deferred.await(entered);
        expect(
          yield* Effect.promise(() =>
            readFile(join(options.workingDirectory, 'project', 'tasdiq.project.json'), 'utf8'),
          ),
        ).toContain('tasdiq.project');
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.isFailure(exit)).toBe(true);
      }),
    );
    expect(await readdir(options.workingDirectory)).toEqual([]);
    await expect(access(options.registryPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
