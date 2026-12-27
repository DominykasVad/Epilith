import { join } from "node:path";
import { type DiffError, type DiffSide, diffTexts } from "../diff/index.js";
import { isValidPageId, pageVersion } from "../page/index.js";
import { findDeletedPage } from "./deleted.js";
import { readExactFileBytes } from "./fs-ops.js";
import type { RepoContext } from "./git-commit.js";
import {
  checkFullHash,
  type DocsState,
  invalidId,
  type LoadedVersion,
  loadVersion,
  readDocsState,
} from "./history.js";
import {
  type PageDiff,
  type PageDiffSide,
  type RepoError,
  type RepoErrorCode,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";

const CURRENT = "current";

function sideError(side: DiffSide, error: RepoError): RepoResult<never> {
  return {
    ok: false,
    error: { ...error, message: `The "${side}" side: ${error.message}` },
  };
}

function diffErrorToRepoError(
  error: DiffError,
  id: string,
  sides: Readonly<Record<DiffSide, LoadedVersion>>,
): RepoResult<never> {
  const codes: Partial<Record<DiffError["code"], RepoErrorCode>> = {
    TEXT_TOO_LARGE: "FILE_TOO_LARGE",
    INVALID_UTF8: "PAGE_ERROR",
    TEMP_FOLDER_FAILED: "IO_ERROR",
    GIT_TIMEOUT: "GIT_TIMEOUT",
  };
  const code = codes[error.code] ?? "GIT_ERROR";
  if (error.side === undefined) {
    return repoErr(code, error.message, { id });
  }
  const { path } = sides[error.side];
  return repoErr(code, `Could not compare "${path}": ${error.message}`, {
    id,
    path,
  });
}

async function loadCurrent(
  ctx: RepoContext,
  state: DocsState,
  id: string,
): Promise<RepoResult<LoadedVersion>> {
  const { scan, filesAtHead } = state;
  const paths = scan.duplicates.get(id)?.map((item) => item.path);
  if (paths !== undefined) {
    return repoErr(
      "DUPLICATE_ID",
      `Duplicate page ID "${id}" found in multiple files: ${paths.join(", ")}. Give each page a unique ID before comparing it.`,
      { id, paths },
    );
  }
  const found = scan.byId.get(id);
  if (found !== undefined) {
    const { page, path, bytes } = found;
    const { title, version } = page;
    return repoOk({ path, title, version, readable: true, bytes });
  }

  const broken = filesAtHead.get(id)?.find((file) => file.problem !== null);
  if (broken !== undefined && broken.problem !== null) {
    const { path, title, problem } = broken;
    if (problem.code !== "PAGE_ERROR") {
      return { ok: false, error: problem };
    }
    // Only a file the scan reached is read, so no symlink is followed.
    const bytes = await readExactFileBytes(join(ctx.root, path));
    if (bytes === null) {
      return repoErr(
        "IO_ERROR",
        `"${path}" was removed or replaced while it was being read. Try again.`,
        { id, path },
      );
    }
    const version = pageVersion(bytes);
    return repoOk({ path, title, version, readable: false, bytes });
  }

  const deleted = findDeletedPage(state, id);
  if (deleted === null) {
    return repoErr(
      "PAGE_NOT_FOUND",
      `Page "${id}" was not found under "docs/" or in the history.`,
      { id },
    );
  }
  const { path, lastReadableCommit } = deleted;
  return repoErr(
    "VERSION_DELETED",
    `Page "${id}" is deleted, so it has no current text.${
      lastReadableCommit === null
        ? ""
        : ` Use the version before the deletion instead: ${lastReadableCommit}.`
    }`,
    {
      id,
      path,
      ...(lastReadableCommit !== null
        ? { previousCommit: lastReadableCommit }
        : {}),
    },
  );
}

function describeSide(side: LoadedVersion): PageDiffSide {
  const { path, title, version, readable } = side;
  return { path, title, version, readable };
}

export async function diffPage(
  ctx: RepoContext,
  id: string,
  from: string,
  to: string,
): Promise<RepoResult<PageDiff>> {
  if (!isValidPageId(id)) {
    return invalidId(id);
  }
  for (const [side, value] of [
    ["from", from],
    ["to", to],
  ] as const) {
    const valid =
      value === CURRENT ? repoOk(undefined) : checkFullHash(id, value);
    if (!valid.ok) {
      return sideError(side, valid.error);
    }
  }

  const state = await readDocsState(ctx);
  if (!state.ok) {
    return state;
  }
  const load = (side: string): Promise<RepoResult<LoadedVersion>> =>
    side === CURRENT
      ? loadCurrent(ctx, state.value, id)
      : loadVersion(ctx, state.value.pages, id, side);

  const older = await load(from);
  if (!older.ok) {
    return sideError("from", older.error);
  }
  const newer = await load(to);
  if (!newer.ok) {
    return sideError("to", newer.error);
  }

  const diff = await diffTexts(older.value.bytes, newer.value.bytes);
  if (!diff.ok) {
    return diffErrorToRepoError(diff.error, id, {
      from: older.value,
      to: newer.value,
    });
  }
  return repoOk({
    from: describeSide(older.value),
    to: describeSide(newer.value),
    diff: diff.value,
  });
}
