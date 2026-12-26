export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_COMMIT_TIMEOUT_MS = 60_000;
export const DEFAULT_INDEX_LOCK_TIMEOUT_MS = 5_000;

export const STRIPPED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
] as const;

export interface GitRunOptions {
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: Uint8Array | string;
}

export interface GitRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export type GitErrorCode =
  "GIT_NOT_FOUND" | "GIT_SPAWN_ERROR" | "GIT_INDEX_LOCKED";

export interface GitError {
  readonly code: GitErrorCode;
  readonly message: string;
}

export type GitResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: GitError };
