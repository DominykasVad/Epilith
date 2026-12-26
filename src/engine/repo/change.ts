import { dirname } from "node:path";
import {
  type Page,
  parsePage,
  removePageTickets,
  replacePageBody,
  replacePagePassage,
  setPageTickets,
  setPageTitle,
} from "../page/index.js";
import { cleanupLeftoverTempFiles, writeFileAtomically } from "./fs-ops.js";
import {
  commitAndRecover,
  commitOutsideEditIfNeeded,
  loadExistingPageForWrite,
  type RepoContext,
  validateExistingPageWriteArgs,
  verifyFileUnchangedOnDisk,
} from "./git-commit.js";
import { withRepoLock } from "./lock.js";
import { pageErrorToRepoError } from "./read.js";
import {
  type ChangePageResult,
  type PageChanges,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import type { Writer } from "./writer.js";

function ticketsEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function applyChangesToText(
  currentText: string,
  currentPage: Page,
  changes: PageChanges,
  relPath: string,
): RepoResult<string> {
  let nextText = currentText;

  if (changes.title !== undefined) {
    const updated = setPageTitle(nextText, changes.title);
    if (!updated.ok) {
      return { ok: false, error: pageErrorToRepoError(updated.error, relPath) };
    }
    if (changes.title.trim() !== currentPage.title) {
      nextText = updated.value;
    }
  }

  if (changes.tickets !== undefined) {
    if (changes.tickets === null) {
      const updated = removePageTickets(nextText);
      if (!updated.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(updated.error, relPath),
        };
      }
      nextText = updated.value;
    } else {
      const updated = setPageTickets(nextText, changes.tickets);
      if (!updated.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(updated.error, relPath),
        };
      }
      if (!ticketsEqual(currentPage.tickets, changes.tickets)) {
        nextText = updated.value;
      }
    }
  }

  if (changes.body !== undefined) {
    const updated = replacePageBody(nextText, changes.body);
    if (!updated.ok) {
      return { ok: false, error: pageErrorToRepoError(updated.error, relPath) };
    }
    nextText = updated.value;
  }

  if (changes.passages !== undefined) {
    for (const passage of changes.passages) {
      const updated = replacePagePassage(nextText, passage.old, passage.new);
      if (!updated.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(updated.error, relPath),
        };
      }
      nextText = updated.value;
    }
  }

  return repoOk(nextText);
}

export async function changePageInRepo(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  changes: PageChanges,
  writer: Writer,
): Promise<RepoResult<ChangePageResult>> {
  const validWriter = validateExistingPageWriteArgs(id, baseVersion, writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (typeof changes !== "object" || changes === null) {
    return repoErr("INVALID_INPUT", "changes must be an object.");
  }

  if (changes.body !== undefined && changes.passages !== undefined) {
    return repoErr(
      "INVALID_INPUT",
      'Provide either "body" or "passages", not both.',
    );
  }

  if (changes.passages !== undefined) {
    if (!Array.isArray(changes.passages)) {
      return repoErr(
        "INVALID_INPUT",
        '"passages" must be a list of { old, new } replacements.',
      );
    }
    for (const item of changes.passages) {
      if (
        typeof item !== "object" ||
        item === null ||
        typeof item.old !== "string" ||
        typeof item.new !== "string"
      ) {
        return repoErr(
          "INVALID_INPUT",
          'Each item in "passages" must have string "old" and "new" fields.',
        );
      }
    }
  }

  return withRepoLock(
    ctx.gitCommonDir,
    async () => {
      const loaded = await loadExistingPageForWrite(
        ctx,
        id,
        baseVersion,
        "saving",
      );
      if (!loaded.ok) {
        return loaded;
      }
      const existing = loaded.value;

      const updated = applyChangesToText(
        existing.text,
        existing.page,
        changes,
        existing.path,
      );
      if (!updated.ok) {
        return updated;
      }

      if (updated.value === existing.text) {
        return repoOk({
          changed: false,
          page: existing.page,
          path: existing.path,
          commit: null,
        });
      }

      const nextBytes = Buffer.from(updated.value, "utf8");
      const reparsed = parsePage(nextBytes);
      if (!reparsed.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(reparsed.error, existing.path),
        };
      }
      const newPage = reparsed.value;

      const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
      if (!outsideCommitted.ok) {
        return outsideCommitted;
      }

      const unchanged = await verifyFileUnchangedOnDisk(existing, "saving");
      if (!unchanged.ok) {
        return unchanged;
      }

      await cleanupLeftoverTempFiles(dirname(existing.fullPath));

      try {
        await writeFileAtomically(existing.fullPath, nextBytes, existing.mode);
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
            after: nextBytes,
          },
        ],
        message: `change ${newPage.type} ${newPage.id}: ${newPage.title}`,
        writer: validWriter.value,
        primaryPath: existing.path,
      });
      if (!committed.ok) {
        return committed;
      }

      return repoOk({
        changed: true,
        page: newPage,
        path: existing.path,
        commit: committed.value,
      });
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
