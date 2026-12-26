import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  cleanupLeftoverTempFiles,
  ensureParentDirs,
  pruneCreatedDirs,
} from "./fs-ops.js";
import {
  commitAndRecover,
  commitOutsideEditIfNeeded,
  loadExistingPageForWrite,
  type RepoContext,
  validateExistingPageWriteArgs,
  verifyFileUnchangedOnDisk,
} from "./git-commit.js";
import { withRepoLock } from "./lock.js";
import { checkTargetPathAvailable, validateRepoPath } from "./path.js";
import {
  type MovePageResult,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import type { Writer } from "./writer.js";

export async function movePageInRepo(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  newPath: string,
  writer: Writer,
): Promise<RepoResult<MovePageResult>> {
  const validWriter = validateExistingPageWriteArgs(id, baseVersion, writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  const parsedTarget = validateRepoPath(newPath);
  if (!parsedTarget.ok) {
    return parsedTarget;
  }

  return withRepoLock(
    ctx.gitCommonDir,
    async () => {
      const loaded = await loadExistingPageForWrite(
        ctx,
        id,
        baseVersion,
        "moving",
      );
      if (!loaded.ok) {
        return loaded;
      }
      const existing = loaded.value;

      const available = await checkTargetPathAvailable(ctx.root, newPath);
      if (!available.ok) {
        return available;
      }

      const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
      if (!outsideCommitted.ok) {
        return outsideCommitted;
      }

      const unchanged = await verifyFileUnchangedOnDisk(existing, "moving");
      if (!unchanged.ok) {
        return unchanged;
      }

      // Re-check target availability after any outside commit so rename never overwrites a newly created file.
      const stillAvailable = await checkTargetPathAvailable(ctx.root, newPath);
      if (!stillAvailable.ok) {
        return stillAvailable;
      }

      const targetSegments = parsedTarget.value;
      const targetFullPath = join(ctx.root, "docs", ...targetSegments);

      const dirCreation = await ensureParentDirs(ctx.root, targetSegments);
      if (!dirCreation.ok) {
        return dirCreation;
      }
      const createdDirs = dirCreation.value;

      await cleanupLeftoverTempFiles(dirname(targetFullPath));
      if (dirname(targetFullPath) !== dirname(existing.fullPath)) {
        await cleanupLeftoverTempFiles(dirname(existing.fullPath));
      }

      try {
        await rename(existing.fullPath, targetFullPath);
      } catch (error) {
        await pruneCreatedDirs(createdDirs);
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to move "${existing.path}" to "${newPath}": ${detail}.`,
          { path: newPath, paths: [existing.path, newPath] },
        );
      }

      const committed = await commitAndRecover(ctx, {
        files: [
          {
            path: existing.path,
            fullPath: existing.fullPath,
            before: existing.bytes,
            beforeMode: existing.mode,
            after: null,
          },
          {
            path: newPath,
            fullPath: targetFullPath,
            before: null,
            after: existing.bytes,
            needsAdd: true,
          },
        ],
        message: `move ${existing.page.type} ${existing.page.id}: ${existing.page.title}`,
        writer: validWriter.value,
        createdDirs,
        primaryPath: newPath,
        isMove: true,
      });
      if (!committed.ok) {
        return committed;
      }

      return repoOk({
        page: existing.page,
        path: newPath,
        commit: committed.value,
      });
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
