import type {
  ChangedResource,
  CliWarning,
  CommandRequest,
  ProjectResources,
} from '@tasdiq/contracts';
import type { TabularImportResult } from '@tasdiq/core';

import type { ProjectMutationRequest } from '../../project/transaction/index.js';

type TestAuthoringCommand = Extract<CommandRequest, { command: `test.${string}` }>;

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
  resource: ChangedResource;
  warnings?: CliWarning[];
};

export {
  type MutationBuildResult,
  type TestAuthoringCommand,
  type TestMutationCommandOptions,
  type TestRequest,
};
