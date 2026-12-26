import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createPage as createPageText,
  generatePageId,
  parsePage,
} from "../page/index.js";
import {
  cleanupLeftoverTempFiles,
  ensureParentDirs,
  isErrno,
  pruneCreatedDirs,
  writeNewFileAtomically,
} from "./fs-ops.js";
import {
  assertRepoWritable,
  commitAndRecover,
  type RepoContext,
} from "./git-commit.js";
import { withRepoLock } from "./lock.js";
import {
  assertDocsDirValid,
  checkTargetPathAvailable,
  validateRepoPath,
} from "./path.js";
import { pageErrorToRepoError, scanDocs } from "./read.js";
import { slugifyTitle } from "./slug.js";
import {
  type CreateRepoPageInput,
  type CreateRepoPageResult,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import { validateWriter, type Writer } from "./writer.js";

async function chooseAutoCreatePath(
  repoRoot: string,
  type: string,
  created: string,
  title: string,
  id: string,
): Promise<RepoResult<string>> {
  const docsCheck = await assertDocsDirValid(repoRoot);
  if (!docsCheck.ok) {
    return docsCheck;
  }

  const folderName = type === "diary" ? "diary" : type;
  const folderRel = `docs/${folderName}`;
  const folderFull = join(docsCheck.value, folderName);

  // Check docs/ for case-only clash on the type folder and ensure the folder isn't a symlink.
  let docsEntries: string[];
  try {
    docsEntries = await readdir(docsCheck.value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr("IO_ERROR", `Could not read "docs" folder: ${detail}.`, {
      path: "docs",
    });
  }

  const lowerFolder = folderName.toLowerCase();
  const folderMatch = docsEntries.find(
    (entry) => entry.toLowerCase() === lowerFolder,
  );
  if (folderMatch !== undefined && folderMatch !== folderName) {
    return repoErr(
      "PATH_EXISTS",
      `Target folder "${folderRel}" conflicts with existing folder "docs/${folderMatch}" differing only in letter case.`,
      { path: folderRel, paths: [folderRel, `docs/${folderMatch}`] },
    );
  }

  let existingNames = new Set<string>();
  try {
    const folderStats = await lstat(folderFull);
    if (folderStats.isSymbolicLink()) {
      return repoErr(
        "SYMLINK_NOT_ALLOWED",
        `Folder "${folderRel}" is a symbolic link, which is not allowed.`,
        { path: folderRel },
      );
    }
    if (!folderStats.isDirectory()) {
      return repoErr(
        "INVALID_PATH",
        `"${folderRel}" exists and is not a directory.`,
        { path: folderRel },
      );
    }
    const entries = await readdir(folderFull);
    existingNames = new Set(entries.map((entry) => entry.toLowerCase()));
  } catch (error) {
    if (!isErrno(error, "ENOENT")) {
      const detail = error instanceof Error ? error.message : String(error);
      return repoErr(
        "IO_ERROR",
        `Could not inspect "${folderRel}": ${detail}.`,
        {
          path: folderRel,
        },
      );
    }
  }

  const slug = slugifyTitle(title, id);
  const stem = type === "diary" ? `${created}-${slug}` : slug;
  const baseFile = `${stem}.md`;
  const chosenFile = existingNames.has(baseFile.toLowerCase())
    ? `${stem}-${id.toLowerCase()}.md`
    : baseFile;

  const chosenPath = `${folderRel}/${chosenFile}`;
  const available = await checkTargetPathAvailable(repoRoot, chosenPath);
  if (!available.ok) {
    return available;
  }

  return repoOk(chosenPath);
}

export async function createPageInRepo(
  ctx: RepoContext,
  input: CreateRepoPageInput,
  writer: Writer,
): Promise<RepoResult<CreateRepoPageResult>> {
  const validWriter = validateWriter(writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (typeof input !== "object" || input === null) {
    return repoErr("INVALID_INPUT", "createPage input must be an object.");
  }

  if (input.path !== undefined) {
    const pathValid = validateRepoPath(input.path);
    if (!pathValid.ok) {
      return pathValid;
    }
  }

  // Pre-validate page fields before acquiring the lock.
  const dryRun = createPageText({
    id: "0000000",
    type: input.type,
    title: input.title,
    created: input.created,
    ...(input.tickets !== undefined ? { tickets: input.tickets } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
  });
  if (!dryRun.ok) {
    return { ok: false, error: pageErrorToRepoError(dryRun.error, input.path) };
  }

  return withRepoLock(
    ctx.gitCommonDir,
    async () => {
      const writable = await assertRepoWritable(ctx);
      if (!writable.ok) {
        return writable;
      }

      const scanned = await scanDocs(ctx.root);
      if (!scanned.ok) {
        return scanned;
      }

      const id = generatePageId((candidate) =>
        scanned.value.allIds.has(candidate),
      );
      const createdText = createPageText({
        id,
        type: input.type,
        title: input.title,
        created: input.created,
        ...(input.tickets !== undefined ? { tickets: input.tickets } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
      });
      if (!createdText.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(createdText.error, input.path),
        };
      }

      const pageBytes = Buffer.from(createdText.value, "utf8");
      const parsed = parsePage(pageBytes);
      if (!parsed.ok) {
        return {
          ok: false,
          error: pageErrorToRepoError(parsed.error, input.path),
        };
      }
      const newPage = parsed.value;

      let targetRelPath: string;
      if (input.path !== undefined) {
        const available = await checkTargetPathAvailable(ctx.root, input.path);
        if (!available.ok) {
          return available;
        }
        targetRelPath = input.path;
      } else {
        const chosen = await chooseAutoCreatePath(
          ctx.root,
          newPage.type,
          newPage.created,
          newPage.title,
          newPage.id,
        );
        if (!chosen.ok) {
          return chosen;
        }
        targetRelPath = chosen.value;
      }

      const validatedPath = validateRepoPath(targetRelPath);
      if (!validatedPath.ok) {
        return validatedPath;
      }
      const innerSegments = validatedPath.value;
      const targetFullPath = join(ctx.root, "docs", ...innerSegments);

      const dirCreation = await ensureParentDirs(ctx.root, innerSegments);
      if (!dirCreation.ok) {
        return dirCreation;
      }
      const createdDirs = dirCreation.value;

      await cleanupLeftoverTempFiles(dirname(targetFullPath));

      try {
        await writeNewFileAtomically(targetFullPath, pageBytes);
      } catch (error) {
        await pruneCreatedDirs(createdDirs);
        if (isErrno(error, "EEXIST")) {
          return repoErr(
            "PATH_EXISTS",
            `Target path "${targetRelPath}" already exists. Choose a different path.`,
            { path: targetRelPath },
          );
        }
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to write "${targetRelPath}": ${detail}.`,
          { path: targetRelPath },
        );
      }

      const committed = await commitAndRecover(ctx, {
        files: [
          {
            path: targetRelPath,
            fullPath: targetFullPath,
            before: null,
            after: pageBytes,
            needsAdd: true,
          },
        ],
        message: `create ${newPage.type} ${newPage.id}: ${newPage.title}`,
        writer: validWriter.value,
        createdDirs,
        primaryPath: targetRelPath,
      });
      if (!committed.ok) {
        return committed;
      }

      return repoOk({
        page: newPage,
        path: targetRelPath,
        commit: committed.value,
      });
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
