import { join } from "node:path";
import {
  isValidPageId,
  MAX_FILE_BYTES,
  pageVersion,
  parsePage,
} from "../page/index.js";
import { readExactFileBytes } from "./fs-ops.js";
import type { RepoContext } from "./git-commit.js";
import {
  type DocsHistory,
  gitOutput,
  readBlobs,
  readDocsHistory,
} from "./history-git.js";
import {
  type FollowedPages,
  type FollowedVersion,
  followPages,
} from "./history-pages.js";
import { type DocsScanResult, scanDocs } from "./read.js";
import {
  type PageHistoryOptions,
  type PageHistoryResult,
  type ReadPageVersionResult,
  type RepoResult,
  repoErr,
  repoOk,
  type UncommittedPage,
} from "./types.js";

const FULL_HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function invalidId(id: string): RepoResult<never> {
  return repoErr(
    "INVALID_ID",
    `Invalid page ID "${id}": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
    { id },
  );
}

async function differsFromHead(
  ctx: RepoContext,
  path: string,
): Promise<RepoResult<boolean>> {
  // --ignored, because a page hidden by .gitignore isn't committed either.
  const status = await gitOutput(ctx, [
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignored",
    "--",
    path,
  ]);
  return status.ok ? repoOk(status.value.length > 0) : status;
}

/** Where the page is at HEAD, by its last committed content. */
async function pathsAtHead(
  ctx: RepoContext,
  history: DocsHistory,
  pages: FollowedPages,
  id: string,
): Promise<RepoResult<string[]>> {
  if (history.head === null || !pages.versions.has(id)) {
    return repoOk([]);
  }
  const tree = await gitOutput(ctx, [
    "ls-tree",
    "-r",
    "-z",
    "--full-tree",
    history.head,
    "--",
    "docs",
  ]);
  if (!tree.ok) {
    return tree;
  }
  const paths: string[] = [];
  for (const entry of tree.value.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const blob = entry.slice(0, tab).split(" ")[2];
    if (blob !== undefined && pages.ownerOf(path, blob) === id) {
      paths.push(path);
    }
  }
  return repoOk(paths);
}

async function findUncommitted(
  ctx: RepoContext,
  history: DocsHistory,
  pages: FollowedPages,
  scan: DocsScanResult,
  id: string,
): Promise<RepoResult<UncommittedPage | null>> {
  const single = scan.byId.get(id);
  const onDisk = single ? [single] : (scan.duplicates.get(id) ?? []);
  for (const { path, page } of onDisk) {
    const differs = await differsFromHead(ctx, path);
    if (!differs.ok) {
      return differs;
    }
    if (differs.value) {
      return repoOk({ path, version: page.version });
    }
  }
  if (onDisk.length > 0) {
    return repoOk(null);
  }

  // No readable file has the ID: it was removed, or its header was broken.
  const headPaths = await pathsAtHead(ctx, history, pages, id);
  if (!headPaths.ok) {
    return headPaths;
  }
  for (const path of headPaths.value) {
    const differs = await differsFromHead(ctx, path);
    if (!differs.ok) {
      return differs;
    }
    if (differs.value) {
      // Only files the scan reached are read, so no symlink is followed.
      const isBroken = scan.problems.some(
        (problem) =>
          problem.path === path && problem.error.code === "PAGE_ERROR",
      );
      const bytes = isBroken
        ? await readExactFileBytes(join(ctx.root, path))
        : null;
      return repoOk({ path, version: bytes && pageVersion(bytes) });
    }
  }
  return repoOk(null);
}

export async function pageHistory(
  ctx: RepoContext,
  id: string,
  options?: PageHistoryOptions,
): Promise<RepoResult<PageHistoryResult>> {
  if (!isValidPageId(id)) {
    return invalidId(id);
  }
  const limit = options?.limit;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    return repoErr(
      "INVALID_INPUT",
      "The history limit must be a whole number of 1 or more. Leave it out to get every version.",
    );
  }

  const history = await readDocsHistory(ctx);
  if (!history.ok) {
    return history;
  }
  const scan = await scanDocs(ctx.root);
  if (!scan.ok) {
    return scan;
  }

  const pages = followPages(history.value);
  const all = pages.versions.get(id) ?? [];
  if (all.length === 0 && !scan.value.allIds.has(id)) {
    return repoErr(
      "PAGE_NOT_FOUND",
      `Page "${id}" was not found under "docs/" or in the history.`,
      { id },
    );
  }

  const uncommitted = await findUncommitted(
    ctx,
    history.value,
    pages,
    scan.value,
    id,
  );
  if (!uncommitted.ok) {
    return uncommitted;
  }

  const versions = all.slice(0, limit).map((item) => item.version);
  return repoOk({
    versions,
    complete: !history.value.shallow && versions.length === all.length,
    ...(uncommitted.value !== null ? { uncommitted: uncommitted.value } : {}),
  });
}

function deletedError(
  id: string,
  deletion: FollowedVersion,
  older: readonly FollowedVersion[],
): RepoResult<never> {
  // Next in the list may be a parallel branch, so look for the same content.
  const previous = older.find((item) => item.blob === deletion.deletedBlob);
  const { commit, path } = deletion.version;
  const hint =
    previous === undefined
      ? ""
      : ` Read the version before it instead: ${previous.version.commit}.`;
  return repoErr(
    "VERSION_DELETED",
    `Page "${id}" was deleted in commit ${commit}, so that version has no text.${hint}`,
    {
      id,
      path,
      ...(previous !== undefined
        ? { previousCommit: previous.version.commit }
        : {}),
    },
  );
}

export async function readPageVersion(
  ctx: RepoContext,
  id: string,
  commit: string,
): Promise<RepoResult<ReadPageVersionResult>> {
  if (!isValidPageId(id)) {
    return invalidId(id);
  }
  if (typeof commit !== "string" || !FULL_HASH_PATTERN.test(commit)) {
    return repoErr(
      "INVALID_INPUT",
      "The commit must be a full hash (40 or 64 hex characters), as listed in the page's history.",
      { id },
    );
  }

  const history = await readDocsHistory(ctx);
  if (!history.ok) {
    return history;
  }
  const versions = followPages(history.value).versions.get(id) ?? [];
  const index = versions.findIndex(
    (item) => item.version.commit === commit.toLowerCase(),
  );
  const found = versions[index];
  if (found === undefined) {
    return repoErr(
      "VERSION_NOT_FOUND",
      `Commit ${commit} is not in the history of page "${id}". Use a commit listed in the page's history.`,
      { id },
    );
  }
  if (found.blob === null) {
    return deletedError(id, found, versions.slice(index + 1));
  }

  const { path, version } = found.version;
  if (version === null) {
    return repoErr(
      "FILE_TOO_LARGE",
      `Page "${id}" in commit ${commit} exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit and can't be read. Use another version.`,
      { id, path },
    );
  }

  const blobs = await readBlobs(ctx, [found.blob]);
  if (!blobs.ok) {
    return blobs;
  }
  const bytes = blobs.value.get(found.blob) ?? Buffer.alloc(0);
  const parsed = parsePage(bytes);
  return repoOk(
    parsed.ok
      ? {
          readable: true,
          page: parsed.value,
          text: bytes.toString("utf8"),
          path,
          version,
        }
      : { readable: false, bytes, path, version },
  );
}
