import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestRepoFixture {
  readonly baseDir: string;
  readonly repoDir: string;
  readonly gitConfigGlobal: string;
  readonly gitEnv: Readonly<Record<string, string>>;
  git(args: readonly string[], cwd?: string): string;
  cleanup(): void;
}

export function createTestRepo(options?: {
  readonly dirName?: string;
  readonly createDocs?: boolean;
  readonly initialCommit?: boolean;
  readonly userName?: string;
  readonly userEmail?: string;
  readonly extraGitConfig?: string;
}): TestRepoFixture {
  const baseDir = mkdtempSync(join(tmpdir(), "epilith-test-"));
  const repoDir = join(baseDir, options?.dirName ?? "planning");
  const gitConfigGlobal = join(baseDir, "gitconfig");
  const userName = options?.userName ?? "Repo Owner";
  const userEmail = options?.userEmail ?? "owner@example.com";

  const configLines = [
    "[user]",
    `  name = ${userName}`,
    `  email = ${userEmail}`,
    "[init]",
    "  defaultBranch = main",
    "[commit]",
    "  gpgsign = false",
    options?.extraGitConfig ?? "",
    "",
  ];
  writeFileSync(gitConfigGlobal, configLines.join("\n"));

  const gitEnv: Record<string, string> = {
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_CONFIG_SYSTEM: "/dev/null",
  };

  const fullEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...gitEnv,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  delete fullEnv.GIT_DIR;
  delete fullEnv.GIT_WORK_TREE;
  delete fullEnv.GIT_INDEX_FILE;
  delete fullEnv.GIT_COMMON_DIR;
  delete fullEnv.GIT_OBJECT_DIRECTORY;
  delete fullEnv.GIT_PREFIX;

  const git = (args: readonly string[], cwd = repoDir): string => {
    return execFileSync("git", [...args], {
      cwd,
      env: fullEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  };

  mkdirSync(repoDir, { recursive: true });
  git(["init"], repoDir);

  if (options?.createDocs !== false) {
    mkdirSync(join(repoDir, "docs"), { recursive: true });
  }

  if (options?.initialCommit === true) {
    writeFileSync(join(repoDir, "README.md"), "# Planning\n");
    git(["add", "--", "README.md"]);
    git(["commit", "-m", "initial"]);
  }

  return {
    baseDir,
    repoDir,
    gitConfigGlobal,
    gitEnv,
    git,
    cleanup() {
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

export function samplePageText(fields: {
  readonly id: string;
  readonly type?: string;
  readonly title?: string;
  readonly created?: string;
  readonly body?: string;
}): string {
  const type = fields.type ?? "note";
  const title = fields.title ?? "Sample Title";
  const created = fields.created ?? "2026-12-25";
  const body = fields.body ?? "Hello body.\n";
  return [
    "---",
    `id: ${fields.id}`,
    `type: ${type}`,
    `title: ${title}`,
    `created: ${created}`,
    "---",
    body,
  ].join("\n");
}
