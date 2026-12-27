import type { GitErrorCode } from "../git/index.js";

export type DiffLineKind = "same" | "added" | "removed";

export interface DiffLine {
  readonly kind: DiffLineKind;
  /** Without its line break. A `\r` before the line break stays. */
  readonly text: string;
  /** Set when this is the last line of its side and no line break follows. */
  readonly noLineBreak?: true;
}

/** Line numbers start at 1. A start is 0 only when that side is empty. */
export interface DiffHunk {
  readonly fromStart: number;
  readonly fromLines: number;
  readonly toStart: number;
  readonly toLines: number;
  readonly lines: readonly DiffLine[];
}

export interface TextDiff {
  readonly added: number;
  readonly removed: number;
  readonly hunks: readonly DiffHunk[];
}

export interface DiffOptions {
  readonly timeoutMs?: number;
}

export type DiffSide = "from" | "to";

export type DiffErrorCode =
  | GitErrorCode
  | "TEXT_TOO_LARGE"
  | "INVALID_UTF8"
  | "TEMP_FOLDER_FAILED"
  | "GIT_TIMEOUT"
  | "GIT_DIFF_FAILED";

export interface DiffError {
  readonly code: DiffErrorCode;
  readonly message: string;
  /** Which text was refused, for TEXT_TOO_LARGE and INVALID_UTF8. */
  readonly side?: DiffSide;
}

export type DiffResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DiffError };

export function diffErr(
  code: DiffErrorCode,
  message: string,
  side?: DiffSide,
): DiffResult<never> {
  return side === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, side } };
}
