import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGitEnv,
  isIndexLockError,
  runGit,
  runGitWithIndexLockRetry,
  STRIPPED_GIT_ENV_VARS,
} from "../../../src/engine/git/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedGitEnv(baseDir: string): Record<string, string> {
  const globalConfig = join(baseDir, "gitconfig");
  writeFileSync(
    globalConfig,
    [
      "[user]",
      "  name = Test User",
      "  email = test@example.com",
      "[init]",
      "  defaultBranch = main",
      "[commit]",
      "  gpgsign = false",
      "",
    ].join("\n"),
  );
  return {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("git runner", () => {
  it("strips inherited git repo redirection variables and sets GIT_TERMINAL_PROMPT=0 and LC_ALL=C", () => {
    const polluted: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_DIR: "/other/.git",
      GIT_WORK_TREE: "/other",
      GIT_INDEX_FILE: "/other/.git/index",
      GIT_COMMON_DIR: "/other/.git",
      GIT_OBJECT_DIRECTORY: "/other/.git/objects",
      GIT_PREFIX: "sub/",
      GIT_GLOB_PATHSPECS: "1",
      GIT_NOGLOB_PATHSPECS: "1",
      GIT_ICASE_PATHSPECS: "1",
      GIT_TERMINAL_PROMPT: "1",
      GIT_LITERAL_PATHSPECS: "0",
      GIT_OPTIONAL_LOCKS: "1",
      LC_ALL: "lt_LT.UTF-8",
    };

    const env = buildGitEnv(polluted, {
      GIT_AUTHOR_NAME: "claude/planner",
    });

    for (const key of STRIPPED_GIT_ENV_VARS) {
      expect(env[key]).toBeUndefined();
    }
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.LC_ALL).toBe("C");
    expect(env.GIT_LITERAL_PATHSPECS).toBe("1");
    expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
    expect(env.GIT_AUTHOR_NAME).toBe("claude/planner");
  });

  it("ignores inherited GIT_DIR and GIT_WORK_TREE when running real git", async () => {
    const base = makeTempDir("epilith-git-env-");
    const env = makeIsolatedGitEnv(base);
    const repoA = join(base, "repo-a");
    const repoB = join(base, "repo-b");

    const initA = await runGit(["init", repoA], { cwd: base, env });
    const initB = await runGit(["init", repoB], { cwd: base, env });
    expect(initA.ok && initA.value.exitCode === 0).toBe(true);
    expect(initB.ok && initB.value.exitCode === 0).toBe(true);

    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(repoB, ".git");
    process.env.GIT_WORK_TREE = repoB;

    try {
      const top = await runGit(["rev-parse", "--show-toplevel"], {
        cwd: repoA,
        env,
      });
      expect(top.ok).toBe(true);
      if (top.ok) {
        expect(top.value.exitCode).toBe(0);
        expect(top.value.stdout.toString("utf8").trim()).toMatch(/repo-a$/);
      }
    } finally {
      if (prevGitDir === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = prevGitDir;
      }
      if (prevWorkTree === undefined) {
        delete process.env.GIT_WORK_TREE;
      } else {
        process.env.GIT_WORK_TREE = prevWorkTree;
      }
    }
  });

  it("captures stdout as raw bytes and passes arguments without a shell", async () => {
    const base = makeTempDir("epilith-git-bytes-");
    const env = makeIsolatedGitEnv(base);
    const repo = join(base, 'repo "quoted" dir');

    const init = await runGit(["init", repo], { cwd: base, env });
    expect(init.ok && init.value.exitCode === 0).toBe(true);

    const rawBytes = Buffer.from([0x00, 0xff, 0x41, 0x0a]);
    writeFileSync(join(repo, "-dashed.bin"), rawBytes);

    const add = await runGit(["add", "--", "-dashed.bin"], { cwd: repo, env });
    expect(add.ok && add.value.exitCode === 0).toBe(true);

    const commit = await runGit(
      [
        "commit",
        "--only",
        "--cleanup=verbatim",
        "-F",
        "-",
        "--",
        "-dashed.bin",
      ],
      {
        cwd: repo,
        env,
        input: "create bin: $(echo should-not-run)\n",
      },
    );
    expect(commit.ok && commit.value.exitCode === 0).toBe(true);

    const cat = await runGit(["cat-file", "-p", "HEAD:-dashed.bin"], {
      cwd: repo,
      env,
    });
    expect(cat.ok).toBe(true);
    if (cat.ok) {
      expect(cat.value.exitCode).toBe(0);
      expect(Buffer.isBuffer(cat.value.stdout)).toBe(true);
      expect(cat.value.stdout.equals(rawBytes)).toBe(true);
    }

    const msg = await runGit(["show", "-s", "--format=%B", "HEAD"], {
      cwd: repo,
      env,
    });
    expect(msg.ok).toBe(true);
    if (msg.ok) {
      expect(msg.value.stdout.toString("utf8").trim()).toBe(
        "create bin: $(echo should-not-run)",
      );
    }
  });

  it("sends SIGTERM on timeout so git removes index.lock", async () => {
    const base = makeTempDir("epilith-git-timeout-");
    const env = makeIsolatedGitEnv(base);
    const repo = join(base, "repo");
    const hangGpg = join(base, "hang-gpg.sh");

    writeFileSync(hangGpg, "#!/bin/sh\nsleep 10\n");
    chmodSync(hangGpg, 0o755);

    const init = await runGit(["init", repo], { cwd: base, env });
    expect(init.ok && init.value.exitCode === 0).toBe(true);

    await runGit(["config", "commit.gpgsign", "true"], { cwd: repo, env });
    await runGit(["config", "gpg.program", hangGpg], { cwd: repo, env });

    writeFileSync(join(repo, "file.txt"), "hello\n");
    await runGit(["add", "--", "file.txt"], { cwd: repo, env });

    const commit = await runGit(["commit", "-m", "test"], {
      cwd: repo,
      env,
      timeoutMs: 250,
    });

    expect(commit.ok).toBe(true);
    if (commit.ok) {
      expect(commit.value.timedOut).toBe(true);
      expect(commit.value.signal).toBe("SIGTERM");
    }
    expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
  });

  it("retries when git index.lock is temporarily held and never deletes it when stuck", async () => {
    const base = makeTempDir("epilith-git-indexlock-");
    const env = makeIsolatedGitEnv(base);
    const repo = join(base, "repo");

    const init = await runGit(["init", repo], { cwd: base, env });
    expect(init.ok && init.value.exitCode === 0).toBe(true);

    writeFileSync(join(repo, "a.txt"), "hello\n");
    const indexLock = join(repo, ".git", "index.lock");
    writeFileSync(indexLock, "locked");

    // Release the lock after a short delay: retry must succeed.
    setTimeout(() => {
      rmSync(indexLock, { force: true });
    }, 100);

    const addOk = await runGitWithIndexLockRetry(
      ["add", "--", "a.txt"],
      { cwd: repo, env },
      2_000,
    );
    expect(addOk.ok).toBe(true);
    if (addOk.ok) {
      expect(addOk.value.exitCode).toBe(0);
    }

    // Keep the lock held past retry timeout: must return GIT_INDEX_LOCKED without deleting it.
    writeFileSync(join(repo, "b.txt"), "world\n");
    writeFileSync(indexLock, "stuck");

    const addFail = await runGitWithIndexLockRetry(
      ["add", "--", "b.txt"],
      { cwd: repo, env },
      200,
    );
    expect(addFail.ok).toBe(false);
    if (!addFail.ok) {
      expect(addFail.error.code).toBe("GIT_INDEX_LOCKED");
    }
    expect(existsSync(indexLock)).toBe(true);
    expect(
      isIndexLockError(
        "fatal: Unable to create '/repo/.git/index.lock': File exists.",
      ),
    ).toBe(true);
  });
});
