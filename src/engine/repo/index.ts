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
export { SLUG_MAX_LENGTH, slugifyTitle } from "./slug.js";
export type {
  ChangePageResult,
  CreateRepoPageInput,
  CreateRepoPageResult,
  DeletePageResult,
  ListPagesResult,
  MovePageResult,
  OpenRepoOptions,
  PageChanges,
  PageEntry,
  PageProblem,
  PassageReplacement,
  ReadPageResult,
  Repo,
  RepoError,
  RepoErrorCode,
  RepoResult,
} from "./types.js";
export {
  type NamedWriter,
  type UserWriter,
  validateWriter,
  WRITER_NAME_MAX_LENGTH,
  type Writer,
  writerAuthorEnv,
} from "./writer.js";
