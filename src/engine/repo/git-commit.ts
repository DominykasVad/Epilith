import { rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type GitRunResult,
  gitStderrText,
  runGit,
  runGitWithIndexLockRetry,
} from "../git/index.js";
import {
  isValidPageId,
  MAX_FILE_BYTES,
  type Page,
  pageVersion,
  parsePage,
} from "../page/index.js";
import {
  entryExists,
  pathExists,
  pruneCreatedDirs,
  readExactFileBytes,
  writeFileAtomically,
} from "./fs-ops.js";
import { type ScannedPage, scanDocs } from "./read.js";
import { type RepoError, type RepoResult, repoErr, repoOk } from "./types.js";
import { validateWriter, type Writer, writerAuthorEnv } from "./writer.js";

const SIGNING_ERROR_PATTERN =
  /gpg|sign|ssh-keygen|pinentry|passphrase|secret key/i;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface RepoContext {
  readonly root: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly commitTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly indexLockTimeoutMs: number;
  readonly gitEnv?: Readonly<Record<string, string | undefined>>;
}

export interface CommitFileSpec {
  readonly path: string;
  readonly fullPath: string;
  /** Exact bytes before the change, or null if the file did not exist before. */
  readonly before: Uint8Array | null;
  /** Original file permissions when before !== null. */
  readonly beforeMode?: number;
  /** Exact bytes after the change, or null if the file was removed/moved away. */
  readonly after: Uint8Array | null;
  /** Whether the file must be `git add`ed before `git commit --only`. */
  readonly needsAdd?: boolean;
}

export interface CommitAndRecoverOptions {
  readonly files: readonly CommitFileSpec[];
  readonly message: string;
  readonly writer: Writer;
  readonly createdDirs?: readonly string[];
  readonly primaryPath?: string;
  /** True when `files` is a `[from, to]` single-rename move pair. */
  readonly isMove?: boolean;
  /**
   * True when `files` were already in their `after` state before Epilith got
   * involved (the user's own change). A failed commit then leaves disk and index
   * alone, because that state is the one to keep.
   */
  readonly alreadyOnDisk?: boolean;
}

/** A page file that HEAD has and the disk doesn't. */
export interface MissingTrackedPage {
  readonly path: string;
  readonly page: Page;
  readonly bytes: Buffer;
}

type WriteAction = "saving" | "moving" | "deleting" | "restoring";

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

export function validateExistingPageWriteArgs(
  id: string,
  baseVersion: string,
  writer: Writer,
): RepoResult<Writer> {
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

  return validWriter;
}

/**
 * Finds the one file with this page ID, or undefined if there is none. Refuses
 * when the repository can't be written to or two files share the ID.
 */
export async function findPageForWrite(
  ctx: RepoContext,
  id: string,
  action: WriteAction,
): Promise<RepoResult<ScannedPage | undefined>> {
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
      `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID before ${action}.`,
      { id, paths: conflictPaths },
    );
  }

  return repoOk(scanned.value.byId.get(id));
}

export async function loadExistingPageForWrite(
  ctx: RepoContext,
  id: string,
  baseVersion: string,
  action: WriteAction,
): Promise<RepoResult<ScannedPage>> {
  const found = await findPageForWrite(ctx, id, action);
  if (!found.ok) {
    return found;
  }

  const existing = found.value;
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
      `Page "${id}" at "${existing.path}" changed since you read it. Re-read the page before ${action}.`,
      {
        id,
        path: existing.path,
        currentText: existing.text,
        currentVersion: existing.page.version,
        currentPath: existing.path,
      },
    );
  }

  return repoOk(existing);
}

/**
 * Re-reads the page file directly before replacing, moving, or deleting it so
 * edits made while an outside commit (or signing approval) was running are
 * never overwritten or lost.
 */
export async function verifyFileUnchangedOnDisk(
  existing: ScannedPage,
  action: WriteAction,
): Promise<RepoResult<void>> {
  const currentBytes = await readExactFileBytes(existing.fullPath);
  if (currentBytes === null) {
    return repoErr(
      "CONFLICT",
      `Page "${existing.page.id}" at "${existing.path}" was removed or replaced before ${action} could complete. Re-read the repository state and try again.`,
      {
        id: existing.page.id,
        path: existing.path,
        currentText: null,
        currentVersion: null,
        currentPath: null,
      },
    );
  }

  if (!currentBytes.equals(existing.bytes)) {
    let currentText: string | null = null;
    try {
      currentText = utf8Decoder.decode(currentBytes);
    } catch {
      currentText = null;
    }
    return repoErr(
      "CONFLICT",
      `Page "${existing.page.id}" at "${existing.path}" changed on disk before ${action} could complete. Re-read the latest version and try again.`,
      {
        id: existing.page.id,
        path: existing.path,
        currentText,
        currentVersion: pageVersion(currentBytes),
        currentPath: existing.path,
      },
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

export async function verifyCommittedState(
  ctx: RepoContext,
  headBefore: string | null,
  expectedMessage: string,
  files: readonly {
    readonly path: string;
    readonly after: Uint8Array | null;
  }[],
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
    if (file.after === null) {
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
      if (!blobRes.value.stdout.equals(Buffer.from(file.after))) {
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
  primaryPath?: string,
): RepoError {
  const gitMessage = gitStderrText(result);
  const pathField = primaryPath ?? paths[0];
  if (result.timedOut) {
    const suffix = gitMessage.length > 0 ? ` Git output: ${gitMessage}` : "";
    return {
      code: "GIT_TIMEOUT",
      message: `Git commit timed out after ${ctx.commitTimeoutMs}ms. If commit signing is enabled, an approval prompt may be waiting.${suffix}`,
      ...(pathField !== undefined ? { path: pathField } : {}),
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
    ...(pathField !== undefined ? { path: pathField } : {}),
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
    // -f with --cached only updates the index (never the file on disk), even if
    // the working-tree file changed after `git add`.
    const rmRes = await runGitWithIndexLockRetry(
      ["rm", "--cached", "-f", "--quiet", "--ignore-unmatch", "--", relPath],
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

interface RollbackOutcome {
  readonly problems: string[];
  readonly notices: string[];
}

async function rollbackMoveFiles(
  from: CommitFileSpec,
  to: CommitFileSpec,
  problems: string[],
  notices: string[],
): Promise<void> {
  const oldExists = await entryExists(from.fullPath);
  const newExists = await entryExists(to.fullPath);

  if (!oldExists && newExists) {
    const newBytes = await readExactFileBytes(to.fullPath);
    const wasEdited =
      to.after !== null &&
      (newBytes === null || !newBytes.equals(Buffer.from(to.after)));
    try {
      await rename(to.fullPath, from.fullPath);
      if (wasEdited) {
        notices.push(
          `"${to.path}" changed on disk while the move was pending, so it was renamed back to "${from.path}" with your edit preserved as an uncommitted change.`,
        );
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(
        `could not rename "${to.path}" back to "${from.path}": ${detail}`,
      );
    }
    return;
  }

  if (oldExists && newExists) {
    notices.push(
      `Could not move "${to.path}" back to "${from.path}" because "${from.path}" already exists; both files were left untouched.`,
    );
    return;
  }

  if (oldExists && !newExists) {
    notices.push(
      `"${to.path}" is gone and "${from.path}" already exists, so neither file was changed.`,
    );
    return;
  }

  // Neither path exists: restore the original content to the old path.
  if (from.before !== null) {
    try {
      await writeFileAtomically(from.fullPath, from.before, from.beforeMode);
      notices.push(
        `"${to.path}" disappeared before rollback, so "${from.path}" was restored from the previous version.`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      problems.push(
        `could not restore "${from.path}" after "${to.path}" disappeared: ${detail}`,
      );
    }
  }
}

async function rollbackFilesAndIndex(
  ctx: RepoContext,
  files: readonly CommitFileSpec[],
  headBefore: string | null,
  createdDirs: readonly string[],
  restoreIndex: boolean,
  isMove: boolean,
): Promise<RollbackOutcome> {
  const problems: string[] = [];
  const notices: string[] = [];

  const moveFrom = isMove ? files[0] : undefined;
  const moveTo = isMove ? files[1] : undefined;
  if (
    isMove &&
    files.length === 2 &&
    moveFrom !== undefined &&
    moveTo !== undefined
  ) {
    await rollbackMoveFiles(moveFrom, moveTo, problems, notices);
  } else {
    for (const file of files) {
      if (file.before !== null && file.after !== null) {
        // Modified file: restore old bytes only if the file still has the bytes we wrote.
        const currentBytes = await readExactFileBytes(file.fullPath);
        if (currentBytes?.equals(Buffer.from(file.after))) {
          try {
            await writeFileAtomically(
              file.fullPath,
              file.before,
              file.beforeMode,
            );
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            problems.push(
              `could not restore "${file.path}" on disk: ${detail}`,
            );
          }
        } else {
          notices.push(
            `"${file.path}" changed on disk meanwhile, so it was not restored and still contains the change.`,
          );
        }
      } else if (file.before === null && file.after !== null) {
        // Created file: remove only if it still has the bytes we wrote.
        const currentBytes = await readExactFileBytes(file.fullPath);
        if (currentBytes?.equals(Buffer.from(file.after))) {
          try {
            await unlink(file.fullPath);
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            problems.push(`could not remove "${file.path}": ${detail}`);
          }
        } else if (await entryExists(file.fullPath)) {
          notices.push(
            `"${file.path}" changed on disk meanwhile, so it was not removed and still contains the change.`,
          );
        }
      } else if (file.before !== null && file.after === null) {
        // Deleted file: restore only if absent on disk.
        if (!(await entryExists(file.fullPath))) {
          try {
            await writeFileAtomically(
              file.fullPath,
              file.before,
              file.beforeMode,
            );
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error);
            problems.push(`could not restore "${file.path}": ${detail}`);
          }
        } else {
          notices.push(
            `"${file.path}" appeared on disk meanwhile, so it was not restored and still contains the change.`,
          );
        }
      }
    }
  }

  if (createdDirs.length > 0) {
    await pruneCreatedDirs(createdDirs);
  }

  if (restoreIndex) {
    for (const file of files) {
      const headHadFile = file.before !== null && headBefore !== null;
      const indexErr = await restoreIndexEntryToHead(
        ctx,
        file.path,
        headHadFile,
      );
      if (indexErr !== null) {
        problems.push(
          `could not restore git index for "${file.path}": ${indexErr}`,
        );
      }
    }
  }

  return { problems, notices };
}

function finalizeRollbackError(
  baseError: RepoError,
  affectedPaths: readonly string[],
  pathField: string | undefined,
  rollback: RollbackOutcome,
): RepoResult<never> {
  const noticeSuffix =
    rollback.notices.length > 0 ? ` ${rollback.notices.join(" ")}` : "";

  if (rollback.problems.length > 0) {
    return repoErr(
      "ROLLBACK_FAILED",
      `${baseError.message}${noticeSuffix} Rollback also failed for ${affectedPaths.map((p) => `"${p}"`).join(", ")}: ${rollback.problems.join("; ")}.`,
      {
        ...(pathField !== undefined ? { path: pathField } : {}),
        paths: affectedPaths,
        ...(baseError.gitMessage !== undefined
          ? { gitMessage: baseError.gitMessage }
          : {}),
      },
    );
  }

  if (noticeSuffix.length > 0) {
    return {
      ok: false,
      error: {
        ...baseError,
        message: `${baseError.message}${noticeSuffix}`,
      },
    };
  }

  return { ok: false, error: baseError };
}

export async function commitAndRecover(
  ctx: RepoContext,
  options: CommitAndRecoverOptions,
): Promise<RepoResult<string>> {
  const {
    files,
    message,
    writer,
    createdDirs = [],
    primaryPath,
    isMove = false,
    alreadyOnDisk = false,
  } = options;
  const affectedPaths = files.map((file) => file.path);
  const pathField = primaryPath ?? affectedPaths[0];
  const headBefore = await getHeadSha(ctx);

  // Stage any new files before committing with --only.
  const stagedNewPaths: string[] = [];
  for (const file of files) {
    if (!file.needsAdd) {
      continue;
    }
    const addRes = await runGitWithIndexLockRetry(
      ["add", "--", file.path],
      {
        cwd: ctx.root,
        ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
      },
      ctx.indexLockTimeoutMs,
    );

    if (!addRes.ok || addRes.value.timedOut || addRes.value.exitCode !== 0) {
      const rollback = await rollbackFilesAndIndex(
        ctx,
        files,
        headBefore,
        createdDirs,
        false,
        isMove,
      );
      for (const alreadyStaged of stagedNewPaths) {
        const unstageErr = await restoreIndexEntryToHead(
          ctx,
          alreadyStaged,
          false,
        );
        if (unstageErr !== null) {
          rollback.problems.push(
            `could not unstage "${alreadyStaged}": ${unstageErr}`,
          );
        }
      }

      const baseError: RepoError = !addRes.ok
        ? {
            code:
              addRes.error.code === "GIT_INDEX_LOCKED"
                ? "GIT_INDEX_LOCKED"
                : "GIT_ERROR",
            message: addRes.error.message,
            ...(pathField !== undefined ? { path: pathField } : {}),
            paths: affectedPaths,
          }
        : {
            code: addRes.value.timedOut ? "GIT_TIMEOUT" : "COMMIT_FAILED",
            message: `Could not stage "${file.path}": ${gitStderrText(addRes.value)}.`,
            ...(pathField !== undefined ? { path: pathField } : {}),
            paths: affectedPaths,
            gitMessage: gitStderrText(addRes.value),
          };

      return finalizeRollbackError(
        baseError,
        affectedPaths,
        pathField,
        rollback,
      );
    }
    stagedNewPaths.push(file.path);
  }

  const commitEnv: Record<string, string | undefined> = {
    ...ctx.gitEnv,
    ...writerAuthorEnv(writer),
  };

  const commitRes = await runGitWithIndexLockRetry(
    [
      "commit",
      "--only",
      "--cleanup=verbatim",
      "-F",
      "-",
      "--",
      ...affectedPaths,
    ],
    {
      cwd: ctx.root,
      timeoutMs: ctx.commitTimeoutMs,
      input: `${message}\n`,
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
      return repoOk(headAfter);
    }
  }

  // Check whether the commit landed after all despite error or timeout.
  const verifiedSha = await verifyCommittedState(
    ctx,
    headBefore,
    message,
    files,
  );
  if (verifiedSha !== null) {
    return repoOk(verifiedSha);
  }

  // git itself leaves the index untouched when `commit --only` fails.
  const rollback: RollbackOutcome = alreadyOnDisk
    ? { problems: [], notices: [] }
    : await rollbackFilesAndIndex(
        ctx,
        files,
        headBefore,
        createdDirs,
        true,
        isMove,
      );

  const baseError: RepoError = !commitRes.ok
    ? {
        code:
          commitRes.error.code === "GIT_INDEX_LOCKED"
            ? "GIT_INDEX_LOCKED"
            : "GIT_ERROR",
        message: commitRes.error.message,
        ...(pathField !== undefined ? { path: pathField } : {}),
        paths: affectedPaths,
      }
    : buildCommitFailureError(ctx, commitRes.value, affectedPaths, pathField);

  return finalizeRollbackError(baseError, affectedPaths, pathField, rollback);
}

/**
 * Finds tracked `*.md` paths under `docs/` that exist in HEAD, are missing on
 * disk, and carry the same page ID in HEAD. Including their removals in the
 * outside commit prevents manual renames from leaving duplicate IDs in git.
 */
export async function findMissingTrackedSameIdPaths(
  ctx: RepoContext,
  pageId: string,
  excludePath?: string,
): Promise<RepoResult<readonly MissingTrackedPage[]>> {
  const diffRes = await runGit(
    [
      "diff",
      "--no-renames",
      "--name-only",
      "--diff-filter=D",
      "-z",
      "HEAD",
      "--",
      "docs",
    ],
    {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    },
  );
  if (!diffRes.ok) {
    return repoErr("GIT_ERROR", diffRes.error.message);
  }
  if (diffRes.value.timedOut) {
    return repoErr(
      "GIT_TIMEOUT",
      "Timed out checking deleted tracked pages under docs/.",
    );
  }
  if (diffRes.value.exitCode !== 0) {
    return repoErr(
      "GIT_ERROR",
      `Could not inspect deleted tracked pages under docs/: ${gitStderrText(diffRes.value)}.`,
      { gitMessage: gitStderrText(diffRes.value) },
    );
  }

  const deletedPaths = diffRes.value.stdout
    .toString("utf8")
    .split("\0")
    .filter(
      (candidate) =>
        candidate.length > 0 &&
        candidate !== excludePath &&
        candidate.endsWith(".md"),
    );

  const matching: MissingTrackedPage[] = [];
  for (const candidatePath of deletedPaths) {
    // Check blob size in HEAD before reading bytes.
    const sizeRes = await runGit(["cat-file", "-s", `HEAD:${candidatePath}`], {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    });
    if (!sizeRes.ok || sizeRes.value.timedOut || sizeRes.value.exitCode !== 0) {
      continue;
    }
    const sizeBytes = Number(sizeRes.value.stdout.toString("utf8").trim());
    if (!Number.isFinite(sizeBytes) || sizeBytes > MAX_FILE_BYTES) {
      continue;
    }

    const blobRes = await runGit(["cat-file", "-p", `HEAD:${candidatePath}`], {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    });
    if (!blobRes.ok || blobRes.value.timedOut || blobRes.value.exitCode !== 0) {
      continue;
    }

    const parsed = parsePage(blobRes.value.stdout);
    if (parsed.ok && parsed.value.id === pageId) {
      matching.push({
        path: candidatePath,
        page: parsed.value,
        bytes: blobRes.value.stdout,
      });
    }
  }

  return repoOk(matching);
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

  let removedOldPaths: readonly string[] = [];
  if (headBefore !== null) {
    const inHeadRes = await runGit(["cat-file", "-e", `HEAD:${scanned.path}`], {
      cwd: ctx.root,
      ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    });
    const trackedInHead =
      inHeadRes.ok &&
      !inHeadRes.value.timedOut &&
      inHeadRes.value.exitCode === 0;
    if (!trackedInHead) {
      const missingSameId = await findMissingTrackedSameIdPaths(
        ctx,
        scanned.page.id,
        scanned.path,
      );
      if (!missingSameId.ok) {
        return missingSameId;
      }
      removedOldPaths = missingSameId.value.map((item) => item.path);
    }
  }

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

  const commitPaths = [scanned.path, ...removedOldPaths];
  const outsideMessage = `change ${scanned.page.type} ${scanned.page.id} outside Epilith: ${scanned.page.title}`;
  // Outside edits are always committed as the user (never as an agent).
  const commitRes = await runGitWithIndexLockRetry(
    ["commit", "--only", "--cleanup=verbatim", "-F", "-", "--", ...commitPaths],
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
      { path: scanned.path, paths: commitPaths },
    );
  }

  if (!commitRes.value.timedOut && commitRes.value.exitCode === 0) {
    return repoOk(undefined);
  }

  const expectedAfter = [
    { path: scanned.path, after: scanned.bytes },
    ...removedOldPaths.map((oldPath) => ({ path: oldPath, after: null })),
  ];
  const verified = await verifyCommittedState(
    ctx,
    headBefore,
    outsideMessage,
    expectedAfter,
  );
  if (verified !== null) {
    return repoOk(undefined);
  }

  if (isUntracked) {
    const rbErr = await restoreIndexEntryToHead(ctx, scanned.path, false);
    if (rbErr !== null) {
      const baseErr = buildCommitFailureError(
        ctx,
        commitRes.value,
        commitPaths,
        scanned.path,
      );
      return repoErr(
        "ROLLBACK_FAILED",
        `${baseErr.message} Additionally, restoring git index for "${scanned.path}" failed: ${rbErr}.`,
        {
          path: scanned.path,
          paths: commitPaths,
          ...(baseErr.gitMessage !== undefined
            ? { gitMessage: baseErr.gitMessage }
            : {}),
        },
      );
    }
  }

  return {
    ok: false,
    error: buildCommitFailureError(
      ctx,
      commitRes.value,
      commitPaths,
      scanned.path,
    ),
  };
}
