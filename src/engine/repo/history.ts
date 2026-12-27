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
  type PageOwner,
} from "./history-pages.js";
import { type DocsScanResult, scanDocs } from "./read.js";
import {
  type PageHistoryOptions,
  type PageHistoryResult,
  type ReadPageVersionResult,
  type RepoError,
  type RepoResult,
  repoErr,
  repoOk,
  type UncommittedPage,
} from "./types.js";

const FULL_HASH_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function invalidId(id: string): RepoResult<never> {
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

/** A file at HEAD that belongs to a page, by its last committed content. */
export interface HeadFile extends PageOwner {
  readonly path: string;
  /** Why the file that is on disk at this path can't be read as a page. */
  readonly problem: RepoError | null;
}

/** What git and the disk say about all pages, each read once. */
export interface DocsState {
  readonly history: DocsHistory;
  readonly pages: FollowedPages;
  readonly scan: DocsScanResult;
  readonly filesAtHead: ReadonlyMap<string, readonly HeadFile[]>;
}

async function readFilesAtHead(
  ctx: RepoContext,
  history: DocsHistory,
  pages: FollowedPages,
  scan: DocsScanResult,
): Promise<RepoResult<Map<string, HeadFile[]>>> {
  const files = new Map<string, HeadFile[]>();
  if (history.head === null) {
    return repoOk(files);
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
  // A duplicate ID is a problem between files that can be read.
  const problems = new Map(
    scan.problems
      .filter(({ error }) => error.code !== "DUPLICATE_ID")
      .map(({ path, error }) => [path, error]),
  );
  for (const entry of tree.value.toString("utf8").split("\0")) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const blob = entry.slice(0, tab).split(" ")[2];
    const owner = blob === undefined ? null : pages.ownerOf(path, blob);
    if (owner !== null) {
      const { id, type, title } = owner;
      const list = files.get(id) ?? [];
      files.set(id, list);
      list.push({ id, type, title, path, problem: problems.get(path) ?? null });
    }
  }
  return repoOk(files);
}

export async function readDocsState(
  ctx: RepoContext,
): Promise<RepoResult<DocsState>> {
  const history = await readDocsHistory(ctx);
  if (!history.ok) {
    return history;
  }
  const scan = await scanDocs(ctx.root);
  if (!scan.ok) {
    return scan;
  }
  const pages = followPages(history.value);
  const filesAtHead = await readFilesAtHead(
    ctx,
    history.value,
    pages,
    scan.value,
  );
  if (!filesAtHead.ok) {
    return filesAtHead;
  }
  return repoOk({
    history: history.value,
    pages,
    scan: scan.value,
    filesAtHead: filesAtHead.value,
  });
}

async function findUncommitted(
  ctx: RepoContext,
  { scan, filesAtHead }: DocsState,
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
  for (const { path, problem } of filesAtHead.get(id) ?? []) {
    const differs = await differsFromHead(ctx, path);
    if (!differs.ok) {
      return differs;
    }
    if (differs.value) {
      // Only files the scan reached are read, so no symlink is followed.
      const bytes =
        problem?.code === "PAGE_ERROR"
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

  const state = await readDocsState(ctx);
  if (!state.ok) {
    return state;
  }
  const { history, pages, scan } = state.value;
  const all = pages.versions.get(id) ?? [];
  if (all.length === 0 && !scan.allIds.has(id)) {
    return repoErr(
      "PAGE_NOT_FOUND",
      `Page "${id}" was not found under "docs/" or in the history.`,
      { id },
    );
  }

  const uncommitted = await findUncommitted(ctx, state.value, id);
  if (!uncommitted.ok) {
    return uncommitted;
  }

  const versions = all.slice(0, limit).map((item) => item.version);
  return repoOk({
    versions,
    complete: !history.shallow && versions.length === all.length,
    ...(uncommitted.value !== null ? { uncommitted: uncommitted.value } : {}),
  });
}

export interface LoadedVersion {
  readonly path: string;
  readonly title: string;
  readonly version: string;
  readonly readable: boolean;
  readonly bytes: Buffer;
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

/** Reads one version's content. Only commits from the page's history pass. */
export async function loadVersion(
  ctx: RepoContext,
  pages: FollowedPages,
  id: string,
  commit: string,
): Promise<RepoResult<LoadedVersion>> {
  const versions = pages.versions.get(id) ?? [];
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

  const { path, title, version, readable } = found.version;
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
  return repoOk({ path, title, version, readable, bytes });
}

export function checkFullHash(id: string, commit: string): RepoResult<void> {
  if (typeof commit !== "string" || !FULL_HASH_PATTERN.test(commit)) {
    return repoErr(
      "INVALID_INPUT",
      "The commit must be a full hash (40 or 64 hex characters), as listed in the page's history.",
      { id },
    );
  }
  return repoOk(undefined);
}

export async function readPageVersion(
  ctx: RepoContext,
  id: string,
  commit: string,
): Promise<RepoResult<ReadPageVersionResult>> {
  if (!isValidPageId(id)) {
    return invalidId(id);
  }
  const valid = checkFullHash(id, commit);
  if (!valid.ok) {
    return valid;
  }
  const history = await readDocsHistory(ctx);
  if (!history.ok) {
    return history;
  }
  const loaded = await loadVersion(ctx, followPages(history.value), id, commit);
  if (!loaded.ok) {
    return loaded;
  }
  const { bytes, path, version } = loaded.value;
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
