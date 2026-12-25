export {
  acquireRepoLock,
  DEFAULT_LOCK_TIMEOUT_MS,
  type RepoLockHandle,
  type RepoLockOptions,
  withRepoLock,
} from "./lock.js";
export { openRepo } from "./open.js";
export {
  assertDocsDirValid,
  checkTargetPathAvailable,
  resolveSafeDocsPath,
  validateRepoPath,
} from "./path.js";
export { listPages, readPage } from "./read.js";
export type {
  ListPagesResult,
  OpenRepoOptions,
  PageEntry,
  PageProblem,
  ReadPageResult,
  Repo,
  RepoError,
  RepoErrorCode,
  RepoResult,
} from "./types.js";
