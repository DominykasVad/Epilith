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
  DeletedPage,
  DeletePageResult,
  ListPagesResult,
  MovePageResult,
  OpenRepoOptions,
  PageChanges,
  PageDeletion,
  PageDiff,
  PageDiffSide,
  PageEntry,
  PageHistoryOptions,
  PageHistoryResult,
  PageProblem,
  PageVersion,
  PageVersionKind,
  PassageReplacement,
  ReadPageResult,
  ReadPageVersionResult,
  Repo,
  RepoError,
  RepoErrorCode,
  RepoResult,
  RestorePageOptions,
  UncommittedPage,
  VersionWriter,
} from "./types.js";
export {
  type NamedWriter,
  type UserWriter,
  validateWriter,
  WRITER_NAME_MAX_LENGTH,
  type Writer,
  writerAuthorEnv,
} from "./writer.js";
