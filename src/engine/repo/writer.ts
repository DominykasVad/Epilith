import { type RepoResult, repoErr, repoOk } from "./types.js";

export const WRITER_NAME_MAX_LENGTH = 64;
const WRITER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

export interface NamedWriter {
  readonly kind: "named";
  readonly name: string;
}

export interface UserWriter {
  readonly kind: "user";
}

export type Writer = NamedWriter | UserWriter;

export function validateWriter(writer: unknown): RepoResult<Writer> {
  if (typeof writer !== "object" || writer === null) {
    return repoErr(
      "INVALID_WRITER",
      'A writer is required for every change ({ kind: "named", name } or { kind: "user" }).',
    );
  }

  const kind = (writer as { kind?: unknown }).kind;
  if (kind === "user") {
    return repoOk({ kind: "user" });
  }

  if (kind === "named") {
    const name = (writer as { name?: unknown }).name;
    if (typeof name !== "string" || name.length === 0) {
      return repoErr(
        "INVALID_WRITER",
        'Named writer must include a non-empty "name".',
      );
    }
    if (name.length > WRITER_NAME_MAX_LENGTH) {
      return repoErr(
        "INVALID_WRITER",
        `Writer name "${name}" is ${name.length} characters, which exceeds the ${WRITER_NAME_MAX_LENGTH}-character limit.`,
      );
    }
    if (!WRITER_NAME_PATTERN.test(name)) {
      return repoErr(
        "INVALID_WRITER",
        `Invalid writer name "${name}": must match [a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)* with at most ${WRITER_NAME_MAX_LENGTH} characters.`,
      );
    }
    return repoOk({ kind: "named", name });
  }

  return repoErr(
    "INVALID_WRITER",
    'Invalid writer: expected { kind: "named", name } or { kind: "user" }.',
  );
}

export function writerAuthorEnv(
  writer: Writer,
): Readonly<Record<string, string>> {
  if (writer.kind === "user") {
    return {};
  }
  const localPart = writer.name.replaceAll("/", "-");
  return {
    GIT_AUTHOR_NAME: writer.name,
    GIT_AUTHOR_EMAIL: `${localPart}@epilith.invalid`,
  };
}
