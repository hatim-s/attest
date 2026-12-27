import type { CliWarning, CommandRequest, ProjectResources } from '@attest/contracts';
import type { TabularImportResult } from '@attest/core';

import type { ProjectMutationRequest } from '../../project/transaction/index.js';
import type { MutationResource } from '../shared/command-result.js';

type TestAuthoringCommand = Extract<
  CommandRequest,
  {
    command:
      | 'test.add'
      | 'test.edit'
      | 'test.case.add'
      | 'test.case.import'
      | 'test.case.remove'
      | 'test.case.rename'
      | 'test.dataset.add'
      | 'test.dataset.attach'
      | 'test.dataset.detach'
      | 'test.dataset.import'
      | 'test.dataset.remove'
      | 'test.dataset.rename'
      | 'test.remove'
      | 'test.rename';
  }
>;

/** The request of one test command. */
type TestRequest<Command extends TestAuthoringCommand['command']> = Extract<
  TestAuthoringCommand,
  { command: Command }
>;

type TestMutationCommandOptions = {
  project?: string;
  preparedImportSource?: Uint8Array;
  readImportStdin: () => AsyncIterable<string | Uint8Array>;
  readStdin: () => Promise<string>;
  request: TestAuthoringCommand;
  workingDirectory: string;
};

/** The project a command would write, and what its result says about the change. */
type MutationBuildResult = {
  affectedTests?: string[];
  candidate: ProjectResources;
  importResult?: TabularImportResult;
  renames?: ProjectMutationRequest['renames'];
  resource: MutationResource;
  warnings?: CliWarning[];
};

export {
  type MutationBuildResult,
  type TestAuthoringCommand,
  type TestMutationCommandOptions,
  type TestRequest,
};
