import type { TextDiff } from "../diff/index.js";
import type { Page, PageError } from "../page/index.js";
import type { Writer } from "./writer.js";

export type RepoErrorCode =
  | "REPO_NOT_FOUND"
  | "NOT_A_GIT_REPO"
  | "BARE_REPO"
  | "MISSING_DOCS_DIR"
  | "SYMLINK_NOT_ALLOWED"
  | "INVALID_PATH"
  | "PATH_EXISTS"
  | "INVALID_ID"
  | "PAGE_NOT_FOUND"
  | "DUPLICATE_ID"
  | "FILE_TOO_LARGE"
  | "PAGE_ERROR"
  | "IO_ERROR"
  | "GIT_ERROR"
  | "GIT_INDEX_LOCKED"
  | "GIT_TIMEOUT"
  | "LOCK_TIMEOUT"
  | "LOCK_ERROR"
  | "INVALID_WRITER"
  | "INVALID_INPUT"
  | "REPO_IN_MERGE"
  | "REPO_IN_REBASE"
  | "REPO_IN_CHERRY_PICK"
  | "REPO_IN_REVERT"
  | "DETACHED_HEAD"
  | "CONFLICT"
  | "COMMIT_FAILED"
  | "ROLLBACK_FAILED"
  | "VERSION_NOT_FOUND"
  | "VERSION_DELETED";

export interface RepoError {
  readonly code: RepoErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly paths?: readonly string[];
  readonly id?: string;
  readonly pageError?: PageError;
  readonly currentText?: string | null;
  readonly currentVersion?: string | null;
  readonly currentPath?: string | null;
  readonly gitMessage?: string;
  /** For `VERSION_DELETED`: the commit holding the page as it was before. */
  readonly previousCommit?: string;
}

export type RepoResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RepoError };

export interface OpenRepoOptions {
  readonly commitTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
  readonly indexLockTimeoutMs?: number;
  readonly gitEnv?: Readonly<Record<string, string | undefined>>;
}

export interface PageEntry {
  readonly page: Page;
  readonly path: string;
}

export interface PageProblem {
  readonly path: string;
  readonly paths?: readonly string[];
  readonly error: RepoError;
}

export interface ListPagesResult {
  readonly pages: readonly PageEntry[];
  readonly problems: readonly PageProblem[];
}

export interface ReadPageResult {
  readonly page: Page;
  readonly text: string;
  readonly path: string;
  readonly version: string;
}

export interface CreateRepoPageInput {
  readonly type: string;
  readonly title: string;
  readonly created: string;
  readonly tickets?: readonly string[];
  readonly body?: string;
  readonly path?: string;
}

export interface CreateRepoPageResult {
  readonly page: Page;
  readonly path: string;
  readonly commit: string;
}

export interface MovePageResult {
  readonly page: Page;
  readonly path: string;
  readonly commit: string;
}

export interface DeletePageResult {
  readonly page: Page;
  readonly path: string;
  readonly commit: string;
}

export interface PassageReplacement {
  readonly old: string;
  readonly new: string;
}

export interface PageChanges {
  readonly title?: string;
  readonly tickets?: readonly string[] | null;
  readonly body?: string;
  readonly passages?: readonly PassageReplacement[];
}

export type ChangePageResult =
  | {
      readonly changed: true;
      readonly page: Page;
      readonly path: string;
      readonly commit: string;
    }
  | {
      readonly changed: false;
      readonly page: Page;
      readonly path: string;
      readonly commit: null;
    };

export type VersionWriter =
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "user"; readonly name: string };

export type PageVersionKind =
  | { readonly kind: "created" }
  | { readonly kind: "changed" }
  | { readonly kind: "moved"; readonly fromPath: string }
  | { readonly kind: "deleted" }
  /** `restoredFrom` comes from the commit message: show it, never run it. */
  | { readonly kind: "restored"; readonly restoredFrom: string }
  | { readonly kind: "merged" };

export type PageVersion = PageVersionKind & {
  readonly commit: string;
  /** Author date, ISO 8601. */
  readonly date: string;
  readonly subject: string;
  readonly writer: VersionWriter;
  readonly path: string;
  /** The last known title if this version has no readable header. */
  readonly title: string;
  /** Null for a deletion, and for a file over the size limit (never read). */
  readonly version: string | null;
  /** False for a deletion and for a file that isn't a valid page. */
  readonly readable: boolean;
};

export interface UncommittedPage {
  readonly path: string;
  /** Null if the page is gone from disk, or its file is over the size limit. */
  readonly version: string | null;
}

export interface PageHistoryOptions {
  readonly limit?: number;
}

export interface PageHistoryResult {
  /** Newest first. */
  readonly versions: readonly PageVersion[];
  /** False if older versions exist, or may exist, that are not listed. */
  readonly complete: boolean;
  readonly uncommitted?: UncommittedPage;
}

export type ReadPageVersionResult =
  | (ReadPageResult & { readonly readable: true })
  | {
      readonly readable: false;
      readonly bytes: Uint8Array;
      readonly path: string;
      readonly version: string;
    };

/** The commit that deleted a page. */
export interface PageDeletion {
  readonly commit: string;
  /** Author date, ISO 8601. */
  readonly date: string;
  readonly writer: VersionWriter;
}

export interface DeletedPage {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  /** Where the page was last. */
  readonly path: string;
  /** The newest version that can be restored; null if there is none. */
  readonly lastReadableCommit: string | null;
  /** False if the page is gone from disk but still in HEAD. */
  readonly committed: boolean;
  /**
   * Missing if not committed, and if a merge left the page out although no
   * commit deleted it.
   */
  readonly deletion?: PageDeletion;
}

export interface PageDiffSide {
  readonly path: string;
  /** The last known title if this side has no readable header. */
  readonly title: string;
  readonly version: string;
  /** False if this side isn't a valid page and was compared as mere text. */
  readonly readable: boolean;
}

export interface PageDiff {
  readonly from: PageDiffSide;
  readonly to: PageDiffSide;
  readonly diff: TextDiff;
}

export interface RestorePageOptions {
  /** Only for a deleted page; the default is its last path. */
  readonly path?: string;
}

export interface Repo {
  readonly root: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  listPages(): Promise<RepoResult<ListPagesResult>>;
  readPage(id: string): Promise<RepoResult<ReadPageResult>>;
  pageHistory(
    id: string,
    options?: PageHistoryOptions,
  ): Promise<RepoResult<PageHistoryResult>>;
  readPageVersion(
    id: string,
    commit: string,
  ): Promise<RepoResult<ReadPageVersionResult>>;
  /** Pages that are in the history but not on disk, newest deletion first. */
  listDeletedPages(): Promise<RepoResult<readonly DeletedPage[]>>;
  /** Each side is a commit from the page's history, or `"current"`. */
  diffPage(id: string, from: string, to: string): Promise<RepoResult<PageDiff>>;
  /** `baseVersion` is null for a deleted page. */
  restorePage(
    id: string,
    commit: string,
    baseVersion: string | null,
    writer: Writer,
    options?: RestorePageOptions,
  ): Promise<RepoResult<ChangePageResult>>;
  createPage(
    input: CreateRepoPageInput,
    writer: Writer,
  ): Promise<RepoResult<CreateRepoPageResult>>;
  changePage(
    id: string,
    baseVersion: string,
    changes: PageChanges,
    writer: Writer,
  ): Promise<RepoResult<ChangePageResult>>;
  movePage(
    id: string,
    baseVersion: string,
    newPath: string,
    writer: Writer,
  ): Promise<RepoResult<MovePageResult>>;
  deletePage(
    id: string,
    baseVersion: string,
    writer: Writer,
  ): Promise<RepoResult<DeletePageResult>>;
}

export function repoOk<T>(value: T): RepoResult<T> {
  return { ok: true, value };
}

export function repoErr<T = never>(
  code: RepoErrorCode,
  message: string,
  extra?: Omit<RepoError, "code" | "message">,
): RepoResult<T> {
  return {
    ok: false,
    error: {
      code,
      message,
      ...extra,
    },
  };
}
