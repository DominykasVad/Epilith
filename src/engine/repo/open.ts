import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DEFAULT_COMMIT_TIMEOUT_MS,
  DEFAULT_INDEX_LOCK_TIMEOUT_MS,
  gitStderrText,
  runGit,
  STRIPPED_GIT_ENV_VARS,
} from "../git/index.js";
import { changePageInRepo } from "./change.js";
import { createPageInRepo } from "./create.js";
import { deletePageInRepo } from "./delete.js";
import { listDeletedPages } from "./deleted.js";
import { diffPage } from "./diff-page.js";
import type { RepoContext } from "./git-commit.js";
import { pageHistory, readPageVersion } from "./history.js";
import { DEFAULT_LOCK_TIMEOUT_MS } from "./lock.js";
import { movePageInRepo } from "./move.js";
import { assertDocsDirValid } from "./path.js";
import { listPages, readPage } from "./read.js";
import { restorePage } from "./restore-page.js";
import {
  type CreateRepoPageInput,
  type OpenRepoOptions,
  type PageChanges,
  type PageHistoryOptions,
  type Repo,
  type RepoResult,
  type RestorePageOptions,
  repoErr,
  repoOk,
} from "./types.js";
import type { Writer } from "./writer.js";

const STRIPPED_SET = new Set<string>(STRIPPED_GIT_ENV_VARS);

export function sanitizeGitEnvOverrides(
  gitEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> | undefined {
  if (gitEnv === undefined) {
    return undefined;
  }
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(gitEnv)) {
    if (
      !STRIPPED_SET.has(key) &&
      key !== "GIT_TERMINAL_PROMPT" &&
      key !== "LC_ALL" &&
      key !== "GIT_LITERAL_PATHSPECS" &&
      key !== "GIT_OPTIONAL_LOCKS"
    ) {
      clean[key] = value;
    }
  }
  return clean;
}

export async function openRepo(
  repoPath: string,
  options?: OpenRepoOptions,
): Promise<RepoResult<Repo>> {
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(repoPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr(
      "REPO_NOT_FOUND",
      `Could not open planning repository at "${repoPath}": ${detail}.`,
      { path: repoPath },
    );
  }

  if (!stats.isDirectory()) {
    return repoErr(
      "REPO_NOT_FOUND",
      `Planning repository path "${repoPath}" is not a directory.`,
      { path: repoPath },
    );
  }

  const safeGitEnv = sanitizeGitEnvOverrides(options?.gitEnv);
  const probe = await runGit(
    [
      "rev-parse",
      "--is-bare-repository",
      "--is-inside-work-tree",
      "--git-dir",
      "--git-common-dir",
    ],
    {
      cwd: repoPath,
      ...(safeGitEnv !== undefined ? { env: safeGitEnv } : {}),
    },
  );

  if (!probe.ok) {
    return repoErr("GIT_ERROR", probe.error.message);
  }

  if (probe.value.timedOut) {
    return repoErr("GIT_TIMEOUT", "Timed out while inspecting git repository.");
  }

  if (probe.value.exitCode !== 0) {
    return repoErr(
      "NOT_A_GIT_REPO",
      `"${repoPath}" is not inside a git repository. Initialize or clone the planning repository first.`,
      { path: repoPath, gitMessage: gitStderrText(probe.value) },
    );
  }

  const lines = probe.value.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  const [isBare, isInsideWorkTree, rawGitDir, rawGitCommonDir] = lines;

  if (isBare === "true") {
    return repoErr(
      "BARE_REPO",
      `"${repoPath}" is a bare git repository. Epilith requires a repository with a working tree.`,
      { path: repoPath },
    );
  }

  if (
    isInsideWorkTree !== "true" ||
    rawGitDir === undefined ||
    rawGitCommonDir === undefined
  ) {
    return repoErr(
      "NOT_A_GIT_REPO",
      `"${repoPath}" is not inside a git working tree.`,
      { path: repoPath },
    );
  }

  const topResult = await runGit(["rev-parse", "--show-toplevel"], {
    cwd: repoPath,
    ...(safeGitEnv !== undefined ? { env: safeGitEnv } : {}),
  });

  if (!topResult.ok) {
    return repoErr("GIT_ERROR", topResult.error.message);
  }

  if (topResult.value.timedOut || topResult.value.exitCode !== 0) {
    return repoErr(
      "NOT_A_GIT_REPO",
      `Could not determine the top folder of git repository "${repoPath}".`,
      { path: repoPath, gitMessage: gitStderrText(topResult.value) },
    );
  }

  const rawTopLevel = topResult.value.stdout
    .toString("utf8")
    .replace(/\r?\n$/, "");
  const root = await realpath(rawTopLevel);
  const gitDir = await realpath(resolve(repoPath, rawGitDir));
  const gitCommonDir = await realpath(resolve(repoPath, rawGitCommonDir));

  const docsCheck = await assertDocsDirValid(root);
  if (!docsCheck.ok) {
    return docsCheck;
  }

  const ctx: RepoContext = {
    root,
    gitDir,
    gitCommonDir,
    commitTimeoutMs: options?.commitTimeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS,
    lockTimeoutMs: options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    indexLockTimeoutMs:
      options?.indexLockTimeoutMs ?? DEFAULT_INDEX_LOCK_TIMEOUT_MS,
    ...(safeGitEnv !== undefined ? { gitEnv: safeGitEnv } : {}),
  };

  return repoOk({
    root,
    gitDir,
    gitCommonDir,
    listPages: () => listPages(root),
    readPage: (id: string) => readPage(root, id),
    pageHistory: (id: string, historyOptions?: PageHistoryOptions) =>
      pageHistory(ctx, id, historyOptions),
    readPageVersion: (id: string, commit: string) =>
      readPageVersion(ctx, id, commit),
    listDeletedPages: () => listDeletedPages(ctx),
    diffPage: (id: string, from: string, to: string) =>
      diffPage(ctx, id, from, to),
    restorePage: (
      id: string,
      commit: string,
      baseVersion: string | null,
      writer: Writer,
      restoreOptions?: RestorePageOptions,
    ) => restorePage(ctx, id, commit, baseVersion, writer, restoreOptions),
    createPage: (input: CreateRepoPageInput, writer: Writer) =>
      createPageInRepo(ctx, input, writer),
    changePage: (
      id: string,
      baseVersion: string,
      changes: PageChanges,
      writer: Writer,
    ) => changePageInRepo(ctx, id, baseVersion, changes, writer),
    movePage: (
      id: string,
      baseVersion: string,
      newPath: string,
      writer: Writer,
    ) => movePageInRepo(ctx, id, baseVersion, newPath, writer),
    deletePage: (id: string, baseVersion: string, writer: Writer) =>
      deletePageInRepo(ctx, id, baseVersion, writer),
  });
}
