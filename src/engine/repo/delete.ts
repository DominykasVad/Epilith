import { unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { cleanupLeftoverTempFiles } from "./fs-ops.js";
import {
  commitAndRecover,
  commitOutsideEditIfNeeded,
  loadExistingPageForWrite,
  type RepoContext,
  validateExistingPageWriteArgs,
  verifyFileUnchangedOnDisk,
} from "./git-commit.js";
import { withRepoLock } from "./lock.js";
import {
  type DeletePageResult,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import type { Writer } from "./writer.js";

export async function deletePageInRepo(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  writer: Writer,
): Promise<RepoResult<DeletePageResult>> {
  const validWriter = validateExistingPageWriteArgs(id, baseVersion, writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  return withRepoLock(
    ctx.gitCommonDir,
    async () => {
      const loaded = await loadExistingPageForWrite(
        ctx,
        id,
        baseVersion,
        "deleting",
      );
      if (!loaded.ok) {
        return loaded;
      }
      const existing = loaded.value;

      const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
      if (!outsideCommitted.ok) {
        return outsideCommitted;
      }

      const unchanged = await verifyFileUnchangedOnDisk(existing, "deleting");
      if (!unchanged.ok) {
        return unchanged;
      }

      await cleanupLeftoverTempFiles(dirname(existing.fullPath));

      try {
        await unlink(existing.fullPath);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to delete "${existing.path}": ${detail}.`,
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
            after: null,
          },
        ],
        message: `delete ${existing.page.type} ${existing.page.id}: ${existing.page.title}`,
        writer: validWriter.value,
        primaryPath: existing.path,
      });
      if (!committed.ok) {
        return committed;
      }

      return repoOk({
        page: existing.page,
        path: existing.path,
        commit: committed.value,
      });
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
