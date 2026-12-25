import { randomBytes } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type GitRunResult,
  gitStderrText,
  runGit,
  runGitWithIndexLockRetry,
} from "../git/index.js";
import {
  createPage as createPageText,
  generatePageId,
  isValidPageId,
  type Page,
  parsePage,
  removePageTickets,
  replacePageBody,
  replacePagePassage,
  setPageTickets,
  setPageTitle,
} from "../page/index.js";
import { withRepoLock } from "./lock.js";
import {
  assertDocsDirValid,
  checkTargetPathAvailable,
  validateRepoPath,
} from "./path.js";
import { pageErrorToRepoError, type ScannedPage, scanDocs } from "./read.js";
import { slugifyTitle } from "./slug.js";
import {
  type ChangePageResult,
  type CreateRepoPageInput,
  type CreateRepoPageResult,
  type DeletePageResult,
  type MovePageResult,
  type PageChanges,
  type RepoError,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";
import { validateWriter, type Writer, writerAuthorEnv } from "./writer.js";

const TEMP_FILE_PATTERN = /^\.epilith-.+\.tmp$/;
const SIGNING_ERROR_PATTERN =
  /gpg|sign|ssh-keygen|pinentry|passphrase|secret key/i;

export interface RepoContext {
  readonly root: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly commitTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly indexLockTimeoutMs: number;
  readonly gitEnv?: Readonly<Record<string, string | undefined>>;
}

export interface ExpectedCommitFile {
  readonly path: string;
  /** Expected blob bytes in HEAD, or null if the path must not exist in HEAD. */
  readonly bytes: Uint8Array | null;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function assertRepoWritable(
  ctx: RepoContext,
): Promise<RepoResult<void>> {
  if (await pathExists(join(ctx.gitDir, "MERGE_HEAD"))) {
    return repoErr(
      "REPO_IN_MERGE",
      "A git merge is in progress in this repository. Finish the merge (`git commit`) or abort it (`git merge --abort`) before saving.",
    );
  }

  if (
    (await pathExists(join(ctx.gitDir, "rebase-merge"))) ||
    (await pathExists(join(ctx.gitDir, "rebase-apply")))
  ) {
    return repoErr(
      "REPO_IN_REBASE",
      "A git rebase is in progress in this repository. Finish it (`git rebase --continue`) or abort it (`git rebase --abort`) before saving.",
    );
  }

  if (await pathExists(join(ctx.gitDir, "CHERRY_PICK_HEAD"))) {
    return repoErr(
      "REPO_IN_CHERRY_PICK",
      "A git cherry-pick is in progress in this repository. Finish it (`git cherry-pick --continue`) or abort it (`git cherry-pick --abort`) before saving.",
    );
  }

  if (await pathExists(join(ctx.gitDir, "REVERT_HEAD"))) {
    return repoErr(
      "REPO_IN_REVERT",
      "A git revert is in progress in this repository. Finish it (`git revert --continue`) or abort it (`git revert --abort`) before saving.",
    );
  }

  const sym = await runGit(["symbolic-ref", "-q", "HEAD"], {
    cwd: ctx.root,
    ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
  });
  if (!sym.ok) {
    return repoErr("GIT_ERROR", sym.error.message);
  }
  if (sym.value.timedOut) {
    return repoErr("GIT_TIMEOUT", "Timed out while checking repository HEAD.");
  }
  if (sym.value.exitCode !== 0) {
    return repoErr(
      "DETACHED_HEAD",
      "The repository is on a detached HEAD. Switch to a branch (for example `git switch main`) before saving.",
    );
  }

  return repoOk(undefined);
}

export async function getHeadSha(ctx: RepoContext): Promise<string | null> {
  const res = await runGit(["rev-parse", "--verify", "HEAD"], {
    cwd: ctx.root,
    ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
  });
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) {
    return null;
  }
  const sha = res.value.stdout.toString("utf8").trim();
  return sha.length > 0 ? sha : null;
}

export async function cleanupLeftoverTempFiles(
  dirFullPath: string,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirFullPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!TEMP_FILE_PATTERN.test(entry.name)) {
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    try {
      await unlink(join(dirFullPath, entry.name));
    } catch {
      // Best-effort cleanup of stale crash files.
    }
  }
}

export async function writeFileAtomically(
  targetFullPath: string,
  bytes: Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = dirname(targetFullPath);
  const tmpName = `.epilith-${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = join(dir, tmpName);

  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_NOFOLLOW;
  const openMode = mode ?? 0o666;

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let renamed = false;
  try {
    handle = await open(tmpPath, flags, openMode);
    if (mode !== undefined) {
      // Explicit chmod preserves permissions even when umask would mask bits off.
      await handle.chmod(mode);
    }
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;

    await rename(tmpPath, targetFullPath);
    renamed = true;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore secondary close error.
      }
    }
    if (!renamed) {
      try {
        await unlink(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}

export async function readExactFileBytes(
  fullPath: string,
): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return null;
    }
    return await handle.readFile();
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export async function verifyCommittedState(
  ctx: RepoContext,
  headBefore: string | null,
  expectedMessage: string,
  files: readonly ExpectedCommitFile[],
): Promise<string | null> {
  const headAfter = await getHeadSha(ctx);
  if (headAfter === null || headAfter === headBefore) {
    return null;
  }

  const msgRes = await runGit(["show", "-s", "--format=%B", "HEAD"], {
    cwd: ctx.root,
    ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
  });
  if (!msgRes.ok || msgRes.value.timedOut || msgRes.value.exitCode !== 0) {
    return null;
  }
  if (msgRes.value.stdout.toString("utf8").trimEnd() !== expectedMessage) {
    return null;
  }

  for (const file of files) {
    if (file.bytes === null) {
      const existsRes = await runGit(["cat-file", "-e", `HEAD:${file.path}`], {
        cwd: ctx.root,
        ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
      });
      if (!existsRes.ok || existsRes.value.timedOut) {
        return null;
      }
      if (existsRes.value.exitCode === 0) {
        return null;
      }
    } else {
      const blobRes = await runGit(["cat-file", "-p", `HEAD:${file.path}`], {
        cwd: ctx.root,
        ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
      });
      if (
        !blobRes.ok ||
        blobRes.value.timedOut ||
        blobRes.value.exitCode !== 0
      ) {
        return null;
      }
      if (!blobRes.value.stdout.equals(Buffer.from(file.bytes))) {
        return null;
      }
    }
  }

  return headAfter;
}

export function buildCommitFailureError(
  ctx: RepoContext,
  result: GitRunResult,
  paths: readonly string[],
): RepoError {
  const gitMessage = gitStderrText(result);
  if (result.timedOut) {
    const suffix = gitMessage.length > 0 ? ` Git output: ${gitMessage}` : "";
    return {
      code: "GIT_TIMEOUT",
      message: `Git commit timed out after ${ctx.commitTimeoutMs}ms. If commit signing is enabled, an approval prompt may be waiting.${suffix}`,
      paths,
      ...(gitMessage.length > 0 ? { gitMessage } : {}),
    };
  }

  const isSigning = SIGNING_ERROR_PATTERN.test(gitMessage);
  const detail =
    gitMessage.length > 0
      ? gitMessage
      : `git exited with code ${String(result.exitCode)}`;
  const hint = isSigning
    ? " If commit signing is enabled, check your signing configuration or whether an approval prompt is waiting."
    : "";

  return {
    code: "COMMIT_FAILED",
    message: `Git commit failed: ${detail}.${hint}`,
    paths,
    ...(gitMessage.length > 0 ? { gitMessage } : {}),
  };
}

export async function restoreIndexEntryToHead(
  ctx: RepoContext,
  relPath: string,
  headExisted: boolean,
): Promise<string | null> {
  if (!headExisted) {
    const rmRes = await runGitWithIndexLockRetry(
      ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", relPath],
      {
        cwd: ctx.root,
        ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
      },
      ctx.indexLockTimeoutMs,
    );
    if (!rmRes.ok) {
      return rmRes.error.message;
    }
    if (rmRes.value.timedOut || rmRes.value.exitCode !== 0) {
      return gitStderrText(rmRes.value) || "failed to unstage file";
    }
    return null;
  }

  // Check first without taking index.lock whether the index even differs from HEAD.
  const diffRes = await runGit(
    ["diff", "--cached", "--quiet", "HEAD", "--", relPath],
    {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    },
  );
  if (diffRes.ok && !diffRes.value.timedOut && diffRes.value.exitCode === 0) {
    return null;
  }

  const resetRes = await runGitWithIndexLockRetry(
    ["reset", "--quiet", "HEAD", "--", relPath],
    {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    },
    ctx.indexLockTimeoutMs,
  );
  if (!resetRes.ok) {
    return resetRes.error.message;
  }
  if (resetRes.value.timedOut || resetRes.value.exitCode !== 0) {
    return gitStderrText(resetRes.value) || "failed to reset index";
  }
  return null;
}

export async function commitOutsideEditIfNeeded(
  ctx: RepoContext,
  scanned: ScannedPage,
): Promise<RepoResult<void>> {
  const statusRes = await runGit(
    ["status", "--porcelain=v1", "-z", "-uall", "--", scanned.path],
    {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    },
  );
  if (!statusRes.ok) {
    return repoErr("GIT_ERROR", statusRes.error.message, {
      path: scanned.path,
    });
  }
  if (statusRes.value.timedOut) {
    return repoErr(
      "GIT_TIMEOUT",
      `Timed out checking git status for "${scanned.path}".`,
      { path: scanned.path },
    );
  }
  if (statusRes.value.exitCode !== 0) {
    return repoErr(
      "GIT_ERROR",
      `Could not check git status for "${scanned.path}": ${gitStderrText(statusRes.value)}.`,
      { path: scanned.path, gitMessage: gitStderrText(statusRes.value) },
    );
  }

  if (statusRes.value.stdout.byteLength === 0) {
    return repoOk(undefined);
  }

  const statusText = statusRes.value.stdout.toString("utf8");
  const isUntracked = statusText.startsWith("??");
  const headBefore = await getHeadSha(ctx);

  if (isUntracked) {
    const addRes = await runGitWithIndexLockRetry(
      ["add", "--", scanned.path],
      {
        cwd: ctx.root,
        ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
      },
      ctx.indexLockTimeoutMs,
    );
    if (!addRes.ok) {
      return repoErr(
        addRes.error.code === "GIT_INDEX_LOCKED"
          ? "GIT_INDEX_LOCKED"
          : "GIT_ERROR",
        addRes.error.message,
        { path: scanned.path },
      );
    }
    if (addRes.value.timedOut || addRes.value.exitCode !== 0) {
      return repoErr(
        "COMMIT_FAILED",
        `Could not stage outside edit for "${scanned.path}": ${gitStderrText(addRes.value)}.`,
        { path: scanned.path, gitMessage: gitStderrText(addRes.value) },
      );
    }
  }

  const outsideMessage = `change ${scanned.page.type} ${scanned.page.id} outside Epilith: ${scanned.page.title}`;
  // Outside edits are always committed as the user (never as an agent).
  const commitRes = await runGitWithIndexLockRetry(
    ["commit", "--only", "--cleanup=verbatim", "-F", "-", "--", scanned.path],
    {
      cwd: ctx.root,
      timeoutMs: ctx.commitTimeoutMs,
      input: `${outsideMessage}\n`,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    },
    ctx.indexLockTimeoutMs,
  );

  if (!commitRes.ok) {
    if (isUntracked) {
      await restoreIndexEntryToHead(ctx, scanned.path, false);
    }
    return repoErr(
      commitRes.error.code === "GIT_INDEX_LOCKED"
        ? "GIT_INDEX_LOCKED"
        : "GIT_ERROR",
      commitRes.error.message,
      { path: scanned.path },
    );
  }

  if (!commitRes.value.timedOut && commitRes.value.exitCode === 0) {
    return repoOk(undefined);
  }

  const verified = await verifyCommittedState(ctx, headBefore, outsideMessage, [
    { path: scanned.path, bytes: scanned.bytes },
  ]);
  if (verified !== null) {
    return repoOk(undefined);
  }

  if (isUntracked) {
    const rbErr = await restoreIndexEntryToHead(ctx, scanned.path, false);
    if (rbErr !== null) {
      const baseErr = buildCommitFailureError(ctx, commitRes.value, [
        scanned.path,
      ]);
      return repoErr(
        "ROLLBACK_FAILED",
        `${baseErr.message} Additionally, restoring git index for "${scanned.path}" failed: ${rbErr}.`,
        {
          path: scanned.path,
          paths: [scanned.path],
          ...(baseErr.gitMessage !== undefined
            ? { gitMessage: baseErr.gitMessage }
            : {}),
        },
      );
    }
  }

  return {
    ok: false,
    error: buildCommitFailureError(ctx, commitRes.value, [scanned.path]),
  };
}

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
  const validWriter = validateWriter(writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (!isValidPageId(id)) {
    return repoErr(
      "INVALID_ID",
      `Invalid page ID "${id}": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
      { id },
    );
  }

  if (typeof baseVersion !== "string" || baseVersion.length === 0) {
    return repoErr(
      "INVALID_INPUT",
      "baseVersion must be the non-empty version string returned when reading the page.",
    );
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
      const writable = await assertRepoWritable(ctx);
      if (!writable.ok) {
        return writable;
      }

      const scanned = await scanDocs(ctx.root);
      if (!scanned.ok) {
        return scanned;
      }

      const duplicate = scanned.value.duplicates.get(id);
      if (duplicate !== undefined) {
        const conflictPaths = duplicate.map((item) => item.path);
        return repoErr(
          "DUPLICATE_ID",
          `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID before saving.`,
          { id, paths: conflictPaths },
        );
      }

      const existing = scanned.value.byId.get(id);
      if (existing === undefined) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" no longer exists (it was deleted since you read it). Re-read the repository state before trying again.`,
          {
            id,
            currentText: null,
            currentVersion: null,
            currentPath: null,
          },
        );
      }

      if (existing.page.version !== baseVersion) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" at "${existing.path}" changed since you read it. Re-read the page and apply your changes to the latest version.`,
          {
            id,
            path: existing.path,
            currentText: existing.text,
            currentVersion: existing.page.version,
            currentPath: existing.path,
          },
        );
      }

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

      const headBefore = await getHeadSha(ctx);
      const commitMessage = `change ${newPage.type} ${newPage.id}: ${newPage.title}`;
      const commitEnv: Record<string, string | undefined> = {
        ...ctx.gitEnv,
        ...writerAuthorEnv(validWriter.value),
      };

      const commitRes = await runGitWithIndexLockRetry(
        [
          "commit",
          "--only",
          "--cleanup=verbatim",
          "-F",
          "-",
          "--",
          existing.path,
        ],
        {
          cwd: ctx.root,
          timeoutMs: ctx.commitTimeoutMs,
          input: `${commitMessage}\n`,
          env: commitEnv,
        },
        ctx.indexLockTimeoutMs,
      );

      if (
        commitRes.ok &&
        !commitRes.value.timedOut &&
        commitRes.value.exitCode === 0
      ) {
        const headAfter = await getHeadSha(ctx);
        if (headAfter !== null) {
          return repoOk({
            changed: true,
            page: newPage,
            path: existing.path,
            commit: headAfter,
          });
        }
      }

      // Check whether the commit actually landed despite error or timeout.
      const verifiedSha = await verifyCommittedState(
        ctx,
        headBefore,
        commitMessage,
        [{ path: existing.path, bytes: nextBytes }],
      );
      if (verifiedSha !== null) {
        return repoOk({
          changed: true,
          page: newPage,
          path: existing.path,
          commit: verifiedSha,
        });
      }

      // Roll back the working-tree file (only if it still holds the bytes we just wrote) and git index.
      const rollbackProblems: string[] = [];
      const currentDiskBytes = await readExactFileBytes(existing.fullPath);
      if (currentDiskBytes?.equals(nextBytes)) {
        try {
          await writeFileAtomically(
            existing.fullPath,
            existing.bytes,
            existing.mode,
          );
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rollbackProblems.push(
            `could not restore "${existing.path}" on disk: ${detail}`,
          );
        }
      }

      const indexErr = await restoreIndexEntryToHead(
        ctx,
        existing.path,
        headBefore !== null,
      );
      if (indexErr !== null) {
        rollbackProblems.push(
          `could not restore git index for "${existing.path}": ${indexErr}`,
        );
      }

      const baseError: RepoError = !commitRes.ok
        ? {
            code:
              commitRes.error.code === "GIT_INDEX_LOCKED"
                ? "GIT_INDEX_LOCKED"
                : "GIT_ERROR",
            message: commitRes.error.message,
            path: existing.path,
            paths: [existing.path],
          }
        : buildCommitFailureError(ctx, commitRes.value, [existing.path]);

      if (rollbackProblems.length > 0) {
        return repoErr(
          "ROLLBACK_FAILED",
          `${baseError.message} Rollback also failed for "${existing.path}": ${rollbackProblems.join("; ")}.`,
          {
            path: existing.path,
            paths: [existing.path],
            ...(baseError.gitMessage !== undefined
              ? { gitMessage: baseError.gitMessage }
              : {}),
          },
        );
      }

      return { ok: false, error: baseError };
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

async function ensureParentDirs(
  repoRoot: string,
  innerSegments: readonly string[],
): Promise<RepoResult<readonly string[]>> {
  const folderSegments = innerSegments.slice(0, -1);
  const createdDirs: string[] = [];
  let current = join(repoRoot, "docs");

  for (let i = 0; i < folderSegments.length; i++) {
    const segment = folderSegments[i];
    if (segment === undefined) {
      continue;
    }
    current = join(current, segment);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) {
        const offending = ["docs", ...folderSegments.slice(0, i + 1)].join("/");
        return repoErr(
          "SYMLINK_NOT_ALLOWED",
          `Folder "${offending}" is a symbolic link, which is not allowed.`,
          { path: offending },
        );
      }
      if (!stats.isDirectory()) {
        const offending = ["docs", ...folderSegments.slice(0, i + 1)].join("/");
        return repoErr(
          "INVALID_PATH",
          `Parent path "${offending}" is not a directory.`,
          { path: offending },
        );
      }
    } catch (error) {
      if (!isErrno(error, "ENOENT")) {
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Could not inspect folder "${current}": ${detail}.`,
        );
      }
      try {
        await mkdir(current);
        createdDirs.push(current);
      } catch (mkdirErr) {
        await pruneCreatedDirs(createdDirs);
        const detail =
          mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr);
        return repoErr(
          "IO_ERROR",
          `Could not create folder "${current}": ${detail}.`,
        );
      }
    }
  }

  return repoOk(createdDirs);
}

async function pruneCreatedDirs(createdDirs: readonly string[]): Promise<void> {
  for (let i = createdDirs.length - 1; i >= 0; i--) {
    const dir = createdDirs[i];
    if (dir !== undefined) {
      try {
        await rmdir(dir);
      } catch {
        // Leave non-empty or concurrently used folders intact.
      }
    }
  }
}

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
        { path: folderRel },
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
        await writeFileAtomically(targetFullPath, pageBytes);
      } catch (error) {
        await pruneCreatedDirs(createdDirs);
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to write "${targetRelPath}": ${detail}.`,
          { path: targetRelPath },
        );
      }

      const headBefore = await getHeadSha(ctx);
      const addRes = await runGitWithIndexLockRetry(
        ["add", "--", targetRelPath],
        {
          cwd: ctx.root,
          ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
        },
        ctx.indexLockTimeoutMs,
      );

      if (!addRes.ok || addRes.value.timedOut || addRes.value.exitCode !== 0) {
        const diskBytes = await readExactFileBytes(targetFullPath);
        if (diskBytes?.equals(pageBytes)) {
          try {
            await unlink(targetFullPath);
          } catch {
            // Reported below if rollback fails.
          }
        }
        await pruneCreatedDirs(createdDirs);

        if (!addRes.ok) {
          return repoErr(
            addRes.error.code === "GIT_INDEX_LOCKED"
              ? "GIT_INDEX_LOCKED"
              : "GIT_ERROR",
            addRes.error.message,
            { path: targetRelPath },
          );
        }
        return repoErr(
          addRes.value.timedOut ? "GIT_TIMEOUT" : "COMMIT_FAILED",
          `Could not stage "${targetRelPath}": ${gitStderrText(addRes.value)}.`,
          { path: targetRelPath, gitMessage: gitStderrText(addRes.value) },
        );
      }

      const commitMessage = `create ${newPage.type} ${newPage.id}: ${newPage.title}`;
      const commitEnv: Record<string, string | undefined> = {
        ...ctx.gitEnv,
        ...writerAuthorEnv(validWriter.value),
      };

      const commitRes = await runGitWithIndexLockRetry(
        [
          "commit",
          "--only",
          "--cleanup=verbatim",
          "-F",
          "-",
          "--",
          targetRelPath,
        ],
        {
          cwd: ctx.root,
          timeoutMs: ctx.commitTimeoutMs,
          input: `${commitMessage}\n`,
          env: commitEnv,
        },
        ctx.indexLockTimeoutMs,
      );

      if (
        commitRes.ok &&
        !commitRes.value.timedOut &&
        commitRes.value.exitCode === 0
      ) {
        const headAfter = await getHeadSha(ctx);
        if (headAfter !== null) {
          return repoOk({
            page: newPage,
            path: targetRelPath,
            commit: headAfter,
          });
        }
      }

      const verifiedSha = await verifyCommittedState(
        ctx,
        headBefore,
        commitMessage,
        [{ path: targetRelPath, bytes: pageBytes }],
      );
      if (verifiedSha !== null) {
        return repoOk({
          page: newPage,
          path: targetRelPath,
          commit: verifiedSha,
        });
      }

      const rollbackProblems: string[] = [];
      const indexErr = await restoreIndexEntryToHead(ctx, targetRelPath, false);
      if (indexErr !== null) {
        rollbackProblems.push(
          `could not unstage "${targetRelPath}": ${indexErr}`,
        );
      }

      const diskBytes = await readExactFileBytes(targetFullPath);
      if (diskBytes?.equals(pageBytes)) {
        try {
          await unlink(targetFullPath);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rollbackProblems.push(
            `could not remove "${targetRelPath}": ${detail}`,
          );
        }
      }
      await pruneCreatedDirs(createdDirs);

      const baseError: RepoError = !commitRes.ok
        ? {
            code:
              commitRes.error.code === "GIT_INDEX_LOCKED"
                ? "GIT_INDEX_LOCKED"
                : "GIT_ERROR",
            message: commitRes.error.message,
            path: targetRelPath,
            paths: [targetRelPath],
          }
        : buildCommitFailureError(ctx, commitRes.value, [targetRelPath]);

      if (rollbackProblems.length > 0) {
        return repoErr(
          "ROLLBACK_FAILED",
          `${baseError.message} Rollback also failed for "${targetRelPath}": ${rollbackProblems.join("; ")}.`,
          {
            path: targetRelPath,
            paths: [targetRelPath],
            ...(baseError.gitMessage !== undefined
              ? { gitMessage: baseError.gitMessage }
              : {}),
          },
        );
      }

      return { ok: false, error: baseError };
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}

export async function movePageInRepo(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  newPath: string,
  writer: Writer,
): Promise<RepoResult<MovePageResult>> {
  const validWriter = validateWriter(writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (!isValidPageId(id)) {
    return repoErr(
      "INVALID_ID",
      `Invalid page ID "${id}": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
      { id },
    );
  }

  if (typeof baseVersion !== "string" || baseVersion.length === 0) {
    return repoErr(
      "INVALID_INPUT",
      "baseVersion must be the non-empty version string returned when reading the page.",
    );
  }

  const parsedTarget = validateRepoPath(newPath);
  if (!parsedTarget.ok) {
    return parsedTarget;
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

      const duplicate = scanned.value.duplicates.get(id);
      if (duplicate !== undefined) {
        const conflictPaths = duplicate.map((item) => item.path);
        return repoErr(
          "DUPLICATE_ID",
          `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID before moving it.`,
          { id, paths: conflictPaths },
        );
      }

      const existing = scanned.value.byId.get(id);
      if (existing === undefined) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" no longer exists (it was deleted since you read it). Re-read the repository state before trying again.`,
          {
            id,
            currentText: null,
            currentVersion: null,
            currentPath: null,
          },
        );
      }

      if (existing.page.version !== baseVersion) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" at "${existing.path}" changed since you read it. Re-read the page and try moving it again.`,
          {
            id,
            path: existing.path,
            currentText: existing.text,
            currentVersion: existing.page.version,
            currentPath: existing.path,
          },
        );
      }

      const available = await checkTargetPathAvailable(ctx.root, newPath);
      if (!available.ok) {
        return available;
      }

      const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
      if (!outsideCommitted.ok) {
        return outsideCommitted;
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
        await writeFileAtomically(
          targetFullPath,
          existing.bytes,
          existing.mode,
        );
      } catch (error) {
        await pruneCreatedDirs(createdDirs);
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to write moved page to "${newPath}": ${detail}. "${existing.path}" was left untouched.`,
          { path: newPath, paths: [existing.path, newPath] },
        );
      }

      try {
        await unlink(existing.fullPath);
      } catch (error) {
        const targetBytes = await readExactFileBytes(targetFullPath);
        if (targetBytes?.equals(existing.bytes)) {
          try {
            await unlink(targetFullPath);
          } catch {
            // Best-effort cleanup.
          }
        }
        await pruneCreatedDirs(createdDirs);
        const detail = error instanceof Error ? error.message : String(error);
        return repoErr(
          "IO_ERROR",
          `Failed to remove original file "${existing.path}" during move to "${newPath}": ${detail}.`,
          { path: existing.path, paths: [existing.path, newPath] },
        );
      }

      const headBefore = await getHeadSha(ctx);
      const addRes = await runGitWithIndexLockRetry(
        ["add", "--", newPath],
        {
          cwd: ctx.root,
          ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
        },
        ctx.indexLockTimeoutMs,
      );

      if (!addRes.ok || addRes.value.timedOut || addRes.value.exitCode !== 0) {
        if (!(await pathExists(existing.fullPath))) {
          try {
            await writeFileAtomically(
              existing.fullPath,
              existing.bytes,
              existing.mode,
            );
          } catch {
            // Handled below.
          }
        }
        const targetBytes = await readExactFileBytes(targetFullPath);
        if (targetBytes?.equals(existing.bytes)) {
          try {
            await unlink(targetFullPath);
          } catch {
            // Handled below.
          }
        }
        await pruneCreatedDirs(createdDirs);

        if (!addRes.ok) {
          return repoErr(
            addRes.error.code === "GIT_INDEX_LOCKED"
              ? "GIT_INDEX_LOCKED"
              : "GIT_ERROR",
            addRes.error.message,
            { path: newPath, paths: [existing.path, newPath] },
          );
        }
        return repoErr(
          addRes.value.timedOut ? "GIT_TIMEOUT" : "COMMIT_FAILED",
          `Could not stage moved file "${newPath}": ${gitStderrText(addRes.value)}.`,
          {
            path: newPath,
            paths: [existing.path, newPath],
            gitMessage: gitStderrText(addRes.value),
          },
        );
      }

      const commitMessage = `move ${existing.page.type} ${existing.page.id}: ${existing.page.title}`;
      const commitEnv: Record<string, string | undefined> = {
        ...ctx.gitEnv,
        ...writerAuthorEnv(validWriter.value),
      };

      const commitRes = await runGitWithIndexLockRetry(
        [
          "commit",
          "--only",
          "--cleanup=verbatim",
          "-F",
          "-",
          "--",
          existing.path,
          newPath,
        ],
        {
          cwd: ctx.root,
          timeoutMs: ctx.commitTimeoutMs,
          input: `${commitMessage}\n`,
          env: commitEnv,
        },
        ctx.indexLockTimeoutMs,
      );

      if (
        commitRes.ok &&
        !commitRes.value.timedOut &&
        commitRes.value.exitCode === 0
      ) {
        const headAfter = await getHeadSha(ctx);
        if (headAfter !== null) {
          return repoOk({
            page: existing.page,
            path: newPath,
            commit: headAfter,
          });
        }
      }

      const verifiedSha = await verifyCommittedState(
        ctx,
        headBefore,
        commitMessage,
        [
          { path: existing.path, bytes: null },
          { path: newPath, bytes: existing.bytes },
        ],
      );
      if (verifiedSha !== null) {
        return repoOk({
          page: existing.page,
          path: newPath,
          commit: verifiedSha,
        });
      }

      const rollbackProblems: string[] = [];
      if (!(await pathExists(existing.fullPath))) {
        try {
          await writeFileAtomically(
            existing.fullPath,
            existing.bytes,
            existing.mode,
          );
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rollbackProblems.push(
            `could not restore "${existing.path}": ${detail}`,
          );
        }
      }

      const targetBytes = await readExactFileBytes(targetFullPath);
      if (targetBytes?.equals(existing.bytes)) {
        try {
          await unlink(targetFullPath);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rollbackProblems.push(`could not remove "${newPath}": ${detail}`);
        }
      }
      await pruneCreatedDirs(createdDirs);

      const newIndexErr = await restoreIndexEntryToHead(ctx, newPath, false);
      if (newIndexErr !== null) {
        rollbackProblems.push(`could not unstage "${newPath}": ${newIndexErr}`);
      }
      const oldIndexErr = await restoreIndexEntryToHead(
        ctx,
        existing.path,
        headBefore !== null,
      );
      if (oldIndexErr !== null) {
        rollbackProblems.push(
          `could not restore git index for "${existing.path}": ${oldIndexErr}`,
        );
      }

      const affectedPaths = [existing.path, newPath];
      const baseError: RepoError = !commitRes.ok
        ? {
            code:
              commitRes.error.code === "GIT_INDEX_LOCKED"
                ? "GIT_INDEX_LOCKED"
                : "GIT_ERROR",
            message: commitRes.error.message,
            path: newPath,
            paths: affectedPaths,
          }
        : buildCommitFailureError(ctx, commitRes.value, affectedPaths);

      if (rollbackProblems.length > 0) {
        return repoErr(
          "ROLLBACK_FAILED",
          `${baseError.message} Rollback also failed for "${existing.path}" / "${newPath}": ${rollbackProblems.join("; ")}.`,
          {
            path: newPath,
            paths: affectedPaths,
            ...(baseError.gitMessage !== undefined
              ? { gitMessage: baseError.gitMessage }
              : {}),
          },
        );
      }

      return { ok: false, error: baseError };
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}

export async function deletePageInRepo(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  writer: Writer,
): Promise<RepoResult<DeletePageResult>> {
  const validWriter = validateWriter(writer);
  if (!validWriter.ok) {
    return validWriter;
  }

  if (!isValidPageId(id)) {
    return repoErr(
      "INVALID_ID",
      `Invalid page ID "${id}": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
      { id },
    );
  }

  if (typeof baseVersion !== "string" || baseVersion.length === 0) {
    return repoErr(
      "INVALID_INPUT",
      "baseVersion must be the non-empty version string returned when reading the page.",
    );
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

      const duplicate = scanned.value.duplicates.get(id);
      if (duplicate !== undefined) {
        const conflictPaths = duplicate.map((item) => item.path);
        return repoErr(
          "DUPLICATE_ID",
          `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID before deleting it.`,
          { id, paths: conflictPaths },
        );
      }

      const existing = scanned.value.byId.get(id);
      if (existing === undefined) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" no longer exists (it was deleted since you read it). Re-read the repository state before trying again.`,
          {
            id,
            currentText: null,
            currentVersion: null,
            currentPath: null,
          },
        );
      }

      if (existing.page.version !== baseVersion) {
        return repoErr(
          "CONFLICT",
          `Page "${id}" at "${existing.path}" changed since you read it. Re-read the page before deleting it.`,
          {
            id,
            path: existing.path,
            currentText: existing.text,
            currentVersion: existing.page.version,
            currentPath: existing.path,
          },
        );
      }

      const outsideCommitted = await commitOutsideEditIfNeeded(ctx, existing);
      if (!outsideCommitted.ok) {
        return outsideCommitted;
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

      const headBefore = await getHeadSha(ctx);
      const commitMessage = `delete ${existing.page.type} ${existing.page.id}: ${existing.page.title}`;
      const commitEnv: Record<string, string | undefined> = {
        ...ctx.gitEnv,
        ...writerAuthorEnv(validWriter.value),
      };

      const commitRes = await runGitWithIndexLockRetry(
        [
          "commit",
          "--only",
          "--cleanup=verbatim",
          "-F",
          "-",
          "--",
          existing.path,
        ],
        {
          cwd: ctx.root,
          timeoutMs: ctx.commitTimeoutMs,
          input: `${commitMessage}\n`,
          env: commitEnv,
        },
        ctx.indexLockTimeoutMs,
      );

      if (
        commitRes.ok &&
        !commitRes.value.timedOut &&
        commitRes.value.exitCode === 0
      ) {
        const headAfter = await getHeadSha(ctx);
        if (headAfter !== null) {
          return repoOk({
            page: existing.page,
            path: existing.path,
            commit: headAfter,
          });
        }
      }

      const verifiedSha = await verifyCommittedState(
        ctx,
        headBefore,
        commitMessage,
        [{ path: existing.path, bytes: null }],
      );
      if (verifiedSha !== null) {
        return repoOk({
          page: existing.page,
          path: existing.path,
          commit: verifiedSha,
        });
      }

      const rollbackProblems: string[] = [];
      if (!(await pathExists(existing.fullPath))) {
        try {
          await writeFileAtomically(
            existing.fullPath,
            existing.bytes,
            existing.mode,
          );
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          rollbackProblems.push(
            `could not restore "${existing.path}": ${detail}`,
          );
        }
      }

      const indexErr = await restoreIndexEntryToHead(
        ctx,
        existing.path,
        headBefore !== null,
      );
      if (indexErr !== null) {
        rollbackProblems.push(
          `could not restore git index for "${existing.path}": ${indexErr}`,
        );
      }

      const baseError: RepoError = !commitRes.ok
        ? {
            code:
              commitRes.error.code === "GIT_INDEX_LOCKED"
                ? "GIT_INDEX_LOCKED"
                : "GIT_ERROR",
            message: commitRes.error.message,
            path: existing.path,
            paths: [existing.path],
          }
        : buildCommitFailureError(ctx, commitRes.value, [existing.path]);

      if (rollbackProblems.length > 0) {
        return repoErr(
          "ROLLBACK_FAILED",
          `${baseError.message} Rollback also failed for "${existing.path}": ${rollbackProblems.join("; ")}.`,
          {
            path: existing.path,
            paths: [existing.path],
            ...(baseError.gitMessage !== undefined
              ? { gitMessage: baseError.gitMessage }
              : {}),
          },
        );
      }

      return { ok: false, error: baseError };
    },
    { timeoutMs: ctx.lockTimeoutMs },
  );
}
