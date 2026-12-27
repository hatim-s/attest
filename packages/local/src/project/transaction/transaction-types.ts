import type { ProjectResources, SemanticOperation } from '@tasdiq/contracts';

type ProjectResourceKind = SemanticOperation['resource']['type'];

type SemanticProjectDiff = {
  operations: readonly SemanticOperation[];
  warnings: readonly string[];
};

type ProjectRenameHint = {
  from: string;
  to: string;
  type: Exclude<ProjectResourceKind, 'project'>;
};

type ProjectMutationRequest = {
  candidate: ProjectResources;
  dryRun?: boolean;
  expectedProjectHash?: string;
  projectRoot: string;
  renames?: readonly ProjectRenameHint[];
  warnings?: readonly string[];
};

type ProjectMutationResult = {
  committed: boolean;
  diff: SemanticProjectDiff;
  projectHashAfter: string;
  projectHashBefore: string;
  transactionId?: string;
};

export {
  type ProjectMutationRequest,
  type ProjectMutationResult,
  type ProjectRenameHint,
  type ProjectResourceKind,
  type SemanticProjectDiff,
};
