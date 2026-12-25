export const MAX_HEADER_BYTES = 16 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export const ID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ID_LENGTH = 7;

export const TYPE_MAX_LENGTH = 32;
export const TITLE_MIN_LENGTH = 1;
export const TITLE_MAX_LENGTH = 200;

export type PageErrorCode =
  | "FILE_TOO_LARGE"
  | "INVALID_UTF8"
  | "MISSING_HEADER"
  | "UNCLOSED_HEADER"
  | "HEADER_TOO_LARGE"
  | "INVALID_YAML"
  | "DUPLICATE_FIELD"
  | "DISALLOWED_YAML_FEATURE"
  | "MISSING_FIELD"
  | "INVALID_FIELD"
  | "EMPTY_PASSAGE"
  | "PASSAGE_NOT_FOUND"
  | "PASSAGE_AMBIGUOUS"
  | "UNSUPPORTED_LAYOUT";

export interface PageError {
  readonly code: PageErrorCode;
  readonly message: string;
  readonly field?: string;
}

export type PageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PageError };

export interface Page {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly created: string;
  readonly tickets?: readonly string[];
  readonly extra: Readonly<Record<string, unknown>>;
  readonly body: string;
  readonly version: string;
}

export interface CreatePageInput {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly created: string;
  readonly tickets?: readonly string[];
  readonly body?: string;
}

export function ok<T>(value: T): PageResult<T> {
  return { ok: true, value };
}

export function err<T = never>(
  code: PageErrorCode,
  message: string,
  field?: string,
): PageResult<T> {
  return field === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, field } };
}
