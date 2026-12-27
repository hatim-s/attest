export { classifyForeignFailure } from './foreign-failure.js';

export { type LocalInfrastructureFailure } from './infrastructure-failure.js';

export {
  LocalError,
  type CallerPath,
  type LocalErrorCode,
  type LocalErrorOptions,
  type RequestPointer,
} from './local-error.js';

export {
  type AnchoredCleanupFailure,
  type AnchoredFileFailure,
} from '../internal/open-anchored.js';
