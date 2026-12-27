import { dirname, join } from "node:path";
import { gitStderrText, runGit } from "../git/index.js";
import { type Page, parsePage } from "../page/index.js";
import {
  cleanupLeftoverTempFiles,
  ensureParentDirs,
  entryExists,
  isErrno,
  pruneCreatedDirs,
  writeFileAtomically,
  writeNewFileAtomically,
} from "./fs-ops.js";
import {
  commitAndRecover,
  commitOutsideEditIfNeeded,
  findMissingTrackedSameIdPaths,
  findPageForWrite,
  getHeadSha,
  loadExistingPageForWrite,
  type MissingTrackedPage,
  type RepoContext,
  verifyFileUnchangedOnDisk,
} from "./git-commit.js";
import { readDocsState } from "./history.js";
import { withRepoLock } from "./lock.js";
import { checkTargetPathAvailable, validateRepoPath } from "./path.js";
import { pageErrorToRepoError, type ScannedPage } from "./read.js";
import {
  type ChangePageResult,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import { validateWriter, type Writer } from "./writer.js";

const FULL_COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface RestorePageTextInput {
  readonly id: string;
  /** The page's complete old text, written exactly as given. */
  readonly bytes: Uint8Array;
  /** Full hash of the commit the text comes from; checked by form only. */
  readonly restoredFrom: string;
  /** Version the caller has read, or null if the page doesn't exist. */
  readonly baseVersion: string | null;
  /** Where to put the page; only for a page that doesn't exist. */
  readonly path?: string;
  readonly writer: Writer;
}

/** The checked input, as both ways of restoring need it. */
interface Restoration {
  readonly page: Page;
  readonly bytes: Buffer;
  readonly message: string;
  readonly writer: Writer;
}

function pageExistsConflict(existing: ScannedPage): RepoResult<never> {
  const { id, version } = existing.page;
  return repoErr(
    "CONFLICT",
    `Page "${id}" exists at "${existing.path}", but the restore expected it to be deleted. Read the page and restore again with its current version.`,
    {
      id,
      path: existing.path,
      currentText: existing.text,
      currentVersion: version,
      currentPath: existing.path,
    },
  );
}

async function restoreExistingPage(
  ctx: RepoContext,
  existing: ScannedPage,
  restoration: Restoration,
): Promise<RepoResult<ChangePageResult>> {
  const { page, bytes, message, writer } = restoration;

  if (existing.bytes.equals(bytes)) {
    return repoOk({
      changed: false,
      page: existing.page,
      path: existing.path,
      commit: null,
    });
  }

  const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
  if (!outsideCommitted.ok) {
    return outsideCommitted;
  }

  const unchanged = await verifyFileUnchangedOnDisk(existing, "restoring");
  if (!unchanged.ok) {
    return unchanged;
  }

  await cleanupLeftoverTempFiles(dirname(existing.fullPath));

  try {
    await writeFileAtomically(existing.fullPath, bytes, existing.mode);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr(
      "IO_ERROR",
      `Failed to write "${existing.path}": ${detail}. The previous file was left intact.`,
      { path: existing.path },
    );
  }

  const committed = await commitAndRecover(ctx, {
    files: [
      {
        path: existing.path,
        fullPath: existing.fullPath,
        before: existing.bytes,
        beforeMode: existing.mode,
        after: bytes,
      },
    ],
    message,
    writer,
    primaryPath: existing.path,
  });
  if (!committed.ok) {
    return committed;
  }

  return repoOk({
    changed: true,
    page,
    path: existing.path,
    commit: committed.value,
  });
}

/**
 * Refuses a target that is free on disk but still belongs to another file in
 * git (deleted by hand, not committed). Writing there would replace that file
 * in the next commit, and its deletion would vanish from history.
 */
async function assertPathFreeInGit(
  ctx: RepoContext,
  path: string,
  headExists: boolean,
  ownDeletedPaths: readonly string[],
): Promise<RepoResult<void>> {
  const listings = [["ls-files", "-z", "--", "docs"]];
  if (headExists) {
    listings.push(["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", "docs"]);
  }

  for (const args of listings) {
    const res = await runGit(args, {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    });
    if (!res.ok) {
      return repoErr("GIT_ERROR", res.error.message, { path });
    }
    if (res.value.timedOut) {
      return repoErr("GIT_TIMEOUT", "Timed out listing pages known to git.", {
        path,
      });
    }
    if (res.value.exitCode !== 0) {
      const gitMessage = gitStderrText(res.value);
      return repoErr(
        "GIT_ERROR",
        `Could not list pages known to git: ${gitMessage}.`,
        { path, gitMessage },
      );
    }

    const taken = res.value.stdout
      .toString("utf8")
      .split("\0")
      .find(
        (tracked) =>
          tracked.toLowerCase() === path.toLowerCase() &&
          !ownDeletedPaths.includes(tracked),
      );
    if (taken !== undefined) {
      return repoErr(
        "PATH_EXISTS",
        `Target path "${path}" is still taken in git by "${taken}", which was deleted without committing that. Commit the deletion first or choose a different path.`,
        { path, paths: [path, taken] },
      );
    }
  }

  return repoOk(undefined);
}

/**
 * Makes sure that no file belongs to the page any more, and returns those whose
 * deletion isn't committed. Must run under the lock, right before the restore.
 */
async function confirmPageMissing(
  ctx: RepoContext,
  id: string,
): Promise<RepoResult<readonly MissingTrackedPage[]>> {
  const found = await findPageForWrite(ctx, id, "restoring");
  if (!found.ok) {
    return found;
  }
  if (found.value !== undefined) {
    return pageExistsConflict(found.value);
  }

  const deleted: MissingTrackedPage[] = [];
  if ((await getHeadSha(ctx)) !== null) {
    const missing = await findMissingTrackedSameIdPaths(ctx, id);
    if (!missing.ok) {
      return missing;
    }
    for (const item of missing.value) {
      // Git also reports a file that was only removed from the index. While
      // something is on disk there, a commit of the path would not be a deletion.
      if (!(await entryExists(join(ctx.root, item.path)))) {
        deleted.push(item);
      }
    }
  }

  // Only the history knows whose file it is once the header is broken. Any file
  // left in HEAD would make the restored page a second one with the same ID.
  const state = await readDocsState(ctx);
  if (!state.ok) {
    return state;
  }
  for (const { path, problem } of state.value.filesAtHead.get(id) ?? []) {
    if (problem !== null) {
      return repoErr(
        "PAGE_ERROR",
        `Page "${id}" is not deleted: its file "${path}" is still there, but its header can't be read. ${problem.message} Repair the file, or delete it and commit that, then restore again.`,
        {
          id,
          path,
          ...(problem.pageError !== undefined
            ? { pageError: problem.pageError }
            : {}),
        },
      );
    }
    if (!deleted.some((item) => item.path === path)) {
      return repoErr(
        "PATH_EXISTS",
        `Page "${id}" is still in git at "${path}", although it is no longer there on disk. Commit that change first, then restore again.`,
        { id, path },
      );
    }
  }
  return repoOk(deleted);
}

async function commitOutsideDeletion(
  ctx: RepoContext,
  deleted: readonly MissingTrackedPage[],
): Promise<RepoResult<void>> {
  const first = deleted[0];
  if (first === undefined) {
    return repoOk(undefined);
  }

  const { type, id, title } = first.page;
  const committed = await commitAndRecover(ctx, {
    files: deleted.map((item) => ({
      path: item.path,
      fullPath: join(ctx.root, item.path),
      before: item.bytes,
      after: null,
    })),
    message: `delete ${type} ${id} outside Epilith: ${title}`,
    writer: { kind: "user" },
    alreadyOnDisk: true,
  });
  return committed.ok ? repoOk(undefined) : committed;
}

async function restoreMissingPage(
  ctx: RepoContext,
  path: string,
  deleted: readonly MissingTrackedPage[],
  restoration: Restoration,
): Promise<RepoResult<ChangePageResult>> {
  const { page, bytes, message, writer } = restoration;

  const validPath = validateRepoPath(path);
  if (!validPath.ok) {
    return validPath;
  }
  const available = await checkTargetPathAvailable(ctx.root, path);
  if (!available.ok) {
    return available;
  }

  const freeInGit = await assertPathFreeInGit(
    ctx,
    path,
    (await getHeadSha(ctx)) !== null,
    deleted.map((item) => item.path),
  );
  if (!freeInGit.ok) {
    return freeInGit;
  }

  if (deleted.length > 0) {
    const deletionCommitted = await commitOutsideDeletion(ctx, deleted);
    if (!deletionCommitted.ok) {
      return deletionCommitted;
    }

    // The commit may have waited for a signature; the user may have brought the
    // page back or used the target path meanwhile.
    const stillMissing = await confirmPageMissing(ctx, page.id);
    if (!stillMissing.ok) {
      return stillMissing;
    }
    const stillAvailable = await checkTargetPathAvailable(ctx.root, path);
    if (!stillAvailable.ok) {
      return stillAvailable;
    }
  }

  const fullPath = join(ctx.root, "docs", ...validPath.value);
  const dirCreation = await ensureParentDirs(ctx.root, validPath.value);
  if (!dirCreation.ok) {
    return dirCreation;
  }
  const createdDirs = dirCreation.value;

  await cleanupLeftoverTempFiles(dirname(fullPath));

  try {
    await writeNewFileAtomically(fullPath, bytes);
  } catch (error) {
    await pruneCreatedDirs(createdDirs);
    if (isErrno(error, "EEXIST")) {
      return repoErr(
        "PATH_EXISTS",
        `Target path "${path}" already exists. Choose a different path.`,
        { path },
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr("IO_ERROR", `Failed to write "${path}": ${detail}.`, {
      path,
    });
  }

  const committed = await commitAndRecover(ctx, {
    files: [{ path, fullPath, before: null, after: bytes, needsAdd: true }],
    message,
    writer,
    createdDirs,
    primaryPath: path,
  });
  if (!committed.ok) {
    return committed;
  }

  return repoOk({ changed: true, page, path, commit: committed.value });
}

/**
 * Makes a page's complete old text the current one, also if the page has been
 * deleted. Where the text comes from is the caller's concern.
 */
export async function restorePageText(
  ctx: RepoContext,
  input: RestorePageTextInput,
): Promise<RepoResult<ChangePageResult>> {
  const { id, restoredFrom, baseVersion, path } = input;

  const validWriter = validateWriter(input.writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (
    typeof restoredFrom !== "string" ||
    !FULL_COMMIT_HASH.test(restoredFrom)
  ) {
    return repoErr(
      "INVALID_INPUT",
      "restoredFrom must be a full commit hash (40 or 64 hex characters).",
    );
  }

  if (
    baseVersion !== null &&
    (typeof baseVersion !== "string" || baseVersion.length === 0)
  ) {
    return repoErr(
      "INVALID_INPUT",
      "baseVersion must be the version string returned when reading the page, or null if the page doesn't exist.",
    );
  }

  if (path !== undefined) {
    const validPath = validateRepoPath(path);
    if (!validPath.ok) {
      return validPath;
    }
  }

  if (!(input.bytes instanceof Uint8Array)) {
    return repoErr("INVALID_INPUT", "bytes must be the page's full text.");
  }
  const parsed = parsePage(input.bytes);
  if (!parsed.ok) {
    return { ok: false, error: pageErrorToRepoError(parsed.error, path) };
  }
  const page = parsed.value;
  if (page.id !== id) {
    return repoErr(
      "INVALID_INPUT",
      `The text to restore belongs to page "${page.id}", not to "${id}". Pick a version of the right page.`,
      { id },
    );
  }

  const restoration: Restoration = {
    page,
    // A copy, so the caller can't change it while the lock is awaited.
    bytes: Buffer.from(input.bytes),
    message: `restore ${page.type} ${page.id}: ${page.title}\n\nRestored-From: ${restoredFrom}`,
    writer: validWriter.value,
  };

  return withRepoLock(
    ctx.gitCommonDir,
    async () => {
      if (baseVersion !== null) {
        const loaded = await loadExistingPageForWrite(
          ctx,
          id,
          baseVersion,
          "restoring",
        );
        if (!loaded.ok) {
          const { code, currentText } = loaded.error;
          if (code === "CONFLICT" && currentText === null) {
            // Not found by its ID: deleted, or there with a broken header?
            const missing = await confirmPageMissing(ctx, id);
            return missing.ok ? loaded : missing;
          }
          return loaded;
        }
        if (path !== undefined) {
          return repoErr(
            "INVALID_INPUT",
            `Page "${id}" exists at "${loaded.value.path}" and stays there when restored. Leave out path, or move the page separately.`,
            { id, path: loaded.value.path },
          );
        }
        return restoreExistingPage(ctx, loaded.value, restoration);
      }

      const missing = await confirmPageMissing(ctx, id);
      if (!missing.ok) {
        return missing;
      }
      if (path === undefined) {
        return repoErr(
          "INVALID_INPUT",
          `Page "${id}" doesn't exist, so path is required: say where under "docs/" to restore it.`,
          { id },
        );
      }
      return restoreMissingPage(ctx, path, missing.value, restoration);
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
