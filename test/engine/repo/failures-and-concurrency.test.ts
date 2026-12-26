import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pageVersion } from "../../../src/engine/page/index.js";
import { writeNewFileAtomically } from "../../../src/engine/repo/fs-ops.js";
import { openRepo } from "../../../src/engine/repo/index.js";
import {
  createTestRepo,
  samplePageText,
  type TestRepoFixture,
} from "./helpers.js";

const SCRIPTS_DIR = resolve("test/engine/repo/scripts");
const TS_LOADER = join(SCRIPTS_DIR, "ts-loader.mjs");
const CONCURRENT_EDITS_SCRIPT = join(SCRIPTS_DIR, "concurrent-edits.ts");
const CONCURRENT_CREATE_SCRIPT = join(SCRIPTS_DIR, "concurrent-create.ts");
const CRASH_SAVE_SCRIPT = join(SCRIPTS_DIR, "crash-save.ts");
const CRASH_MOVE_SCRIPT = join(SCRIPTS_DIR, "crash-move.ts");
const WAIT_SIGN_SCRIPT = join(SCRIPTS_DIR, "wait-sign.mjs");

function waitForFile(filePath: string): Promise<string> {
  if (existsSync(filePath)) {
    return Promise.resolve(readFileSync(filePath, "utf8"));
  }
  const dir = dirname(filePath);
  const name = basename(filePath);
  return new Promise((resolveFile) => {
    const watcher = watch(dir, (_event, changedName) => {
      if (
        (changedName === null || changedName === name) &&
        existsSync(filePath)
      ) {
        watcher.close();
        resolveFile(readFileSync(filePath, "utf8"));
      }
    });
    if (existsSync(filePath)) {
      watcher.close();
      resolveFile(readFileSync(filePath, "utf8"));
    }
  });
}

const fixtures: TestRepoFixture[] = [];

function trackFixture(fixture: TestRepoFixture): TestRepoFixture {
  fixtures.push(fixture);
  return fixture;
}

function writeHook(repoDir: string, hookName: string, body: string): string {
  const hooksDir = join(repoDir, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, hookName);
  writeFileSync(hookPath, body);
  chmodSync(hookPath, 0o755);
  return hookPath;
}

function spawnSyncedWorker(scriptPath: string, args: readonly string[]) {
  const child = spawn(
    process.execPath,
    ["--import", TS_LOADER, scriptPath, ...args],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let stdout = "";
  let stderr = "";
  const readyWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (stdout.includes("READY\n")) {
      while (readyWaiters.length > 0) {
        readyWaiters.pop()?.resolve();
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolveExit) => {
    child.on("close", (code, signal) => {
      while (readyWaiters.length > 0) {
        readyWaiters
          .pop()
          ?.reject(
            new Error(
              `Worker exited before READY (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
            ),
          );
      }
      resolveExit({ code, signal, stdout, stderr });
    });
  });

  const waitReady = (): Promise<void> => {
    if (stdout.includes("READY\n")) {
      return Promise.resolve();
    }
    return new Promise((res, rej) => {
      readyWaiters.push({ resolve: res, reject: rej });
    });
  };

  const go = (): void => {
    child.stdin.write("GO\n");
    child.stdin.end();
  };

  return { child, waitReady, go, exited };
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

describe("commit failure recovery", () => {
  it("rolls back change, create, move, and delete on failing pre-commit hook without disturbing staged files", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const seeded = await repo.createPage(
      { type: "note", title: "Original", created: "2026-12-25", body: "v1\n" },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const originalFull = join(fx.repoDir, seeded.value.path);
    const originalDiskText = readFileSync(originalFull, "utf8");
    const headBefore = fx.git(["rev-parse", "HEAD"]).trim();

    // Stage and dirty an unrelated file.
    writeFileSync(join(fx.repoDir, "other.txt"), "staged-val\n");
    fx.git(["add", "--", "other.txt"]);
    writeFileSync(join(fx.repoDir, "other.txt"), "worktree-val\n");

    // Install failing pre-commit hook.
    writeHook(
      fx.repoDir,
      "pre-commit",
      "#!/bin/sh\necho 'hook rejected commit' >&2\nexit 1\n",
    );

    const assertStateIntact = () => {
      expect(fx.git(["rev-parse", "HEAD"]).trim()).toBe(headBefore);
      expect(readFileSync(originalFull, "utf8")).toBe(originalDiskText);
      expect(fx.git(["status", "--porcelain=v1"])).toBe("AM other.txt\n");
      expect(fx.git(["show", ":other.txt"])).toBe("staged-val\n");
      expect(existsSync(join(fx.repoDir, ".git", "index.lock"))).toBe(false);
    };

    // 1. Failing changePage
    const failedChange = await repo.changePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { title: "Changed", body: "v2\n" },
      { kind: "user" },
    );
    expect(failedChange.ok).toBe(false);
    if (!failedChange.ok) {
      expect(failedChange.error.code).toBe("COMMIT_FAILED");
      expect(failedChange.error.message).toContain("hook rejected commit");
    }
    assertStateIntact();

    // 2. Failing createPage (new file and empty new folder removed)
    const failedCreate = await repo.createPage(
      {
        type: "design",
        title: "New Design",
        created: "2026-12-25",
        path: "docs/newfolder/created.md",
      },
      { kind: "user" },
    );
    expect(failedCreate.ok).toBe(false);
    expect(existsSync(join(fx.repoDir, "docs/newfolder/created.md"))).toBe(
      false,
    );
    expect(existsSync(join(fx.repoDir, "docs/newfolder"))).toBe(false);
    assertStateIntact();

    // 3. Failing movePage (old file restored, new file and folder removed)
    const failedMove = await repo.movePage(
      seeded.value.page.id,
      seeded.value.page.version,
      "docs/moved-dir/dest.md",
      { kind: "user" },
    );
    expect(failedMove.ok).toBe(false);
    expect(existsSync(join(fx.repoDir, "docs/moved-dir/dest.md"))).toBe(false);
    expect(existsSync(join(fx.repoDir, "docs/moved-dir"))).toBe(false);
    assertStateIntact();

    // 4. Failing deletePage (deleted file restored)
    const failedDelete = await repo.deletePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { kind: "user" },
    );
    expect(failedDelete.ok).toBe(false);
    assertStateIntact();
  });

  it("does not overwrite a file during rollback if it changed externally before rollback", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const seeded = await opened.value.createPage(
      { type: "note", title: "Guard", created: "2026-12-25", body: "v1\n" },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const pageFull = join(fx.repoDir, seeded.value.path);
    writeHook(
      fx.repoDir,
      "pre-commit",
      `#!/bin/sh\nprintf 'external edit\\n' > ${JSON.stringify(pageFull)}\nexit 1\n`,
    );

    const res = await opened.value.changePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { body: "v2\n" },
      { kind: "user" },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain(seeded.value.path);
      expect(res.error.message).toMatch(/not restored/i);
      expect(res.error.message).toMatch(/still contains/i);
    }
    expect(readFileSync(pageFull, "utf8")).toBe("external edit\n");
  });

  it("refuses with CONFLICT and preserves both edits when the page is edited while an outside-edit signature is pending (change, move, delete)", async () => {
    for (const op of ["change", "move", "delete"] as const) {
      const fx = trackFixture(
        createTestRepo({
          initialCommit: true,
          userName: "Owner",
          userEmail: "owner@example.com",
        }),
      );
      const gpgWrapper = join(fx.baseDir, "gpg-wait.sh");
      writeFileSync(
        gpgWrapper,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(WAIT_SIGN_SCRIPT)} "$@"\n`,
      );
      chmodSync(gpgWrapper, 0o755);

      const pageRel = "docs/note/pending.md";
      const pageFull = join(fx.repoDir, pageRel);
      mkdirSync(dirname(pageFull), { recursive: true });
      writeFileSync(
        pageFull,
        samplePageText({
          id: "P777777",
          title: "Pending",
          body: "initial\n",
        }),
      );
      fx.git(["add", "--", pageRel]);
      fx.git(["commit", "-m", "seed pending"]);

      // Turn on scripted signing for subsequent commits.
      fx.git(["config", "commit.gpgsign", "true"]);
      fx.git(["config", "gpg.program", gpgWrapper]);

      // First uncommitted outside edit by the user.
      const firstEditText = samplePageText({
        id: "P777777",
        title: "Pending",
        body: "first user edit\n",
      });
      writeFileSync(pageFull, firstEditText);

      const readyFile = join(fx.baseDir, `signer-ready-${op}.pid`);
      const opened = await openRepo(fx.repoDir, {
        gitEnv: {
          ...fx.gitEnv,
          EPILITH_SIGN_READY_FILE: readyFile,
        },
        commitTimeoutMs: 10_000,
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const repo = opened.value;

      const read = await repo.readPage("P777777");
      expect(read.ok).toBe(true);
      if (!read.ok) return;

      // Start the operation; it will pause inside git commit signing the outside edit.
      const pendingOp =
        op === "change"
          ? repo.changePage(
              "P777777",
              read.value.version,
              { body: "agent overwrite\n" },
              { kind: "named", name: "claude/planner" },
            )
          : op === "move"
            ? repo.movePage(
                "P777777",
                read.value.version,
                "docs/note/moved-pending.md",
                { kind: "named", name: "claude/planner" },
              )
            : repo.deletePage("P777777", read.value.version, {
                kind: "named",
                name: "claude/planner",
              });

      const pidText = await waitForFile(readyFile);
      const signerPid = Number(pidText.trim());

      // While signing approval is pending, the user makes a second edit.
      const secondEditText = samplePageText({
        id: "P777777",
        title: "Pending",
        body: "second user edit during signing\n",
      });
      writeFileSync(pageFull, secondEditText);

      // Approve the signature so the outside commit finishes.
      process.kill(signerPid, "SIGUSR1");

      const result = await pendingOp;
      expect(result.ok, `${op} should refuse with CONFLICT`).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("CONFLICT");
        expect(result.error.currentText).toBe(secondEditText);
        expect(result.error.currentVersion).toBe(
          pageVersion(Buffer.from(secondEditText, "utf8")),
        );
      }

      // Second edit must remain intact on disk; move target must not exist.
      expect(readFileSync(pageFull, "utf8")).toBe(secondEditText);
      expect(existsSync(join(fx.repoDir, "docs/note/moved-pending.md"))).toBe(
        false,
      );

      // The outside commit with the first edit stays in git history.
      expect(fx.git(["log", "-1", "--format=%s"]).trim()).toBe(
        "change note P777777 outside Epilith: Pending",
      );
      expect(fx.git(["cat-file", "-p", `HEAD:${pageRel}`])).toBe(firstEditText);
    }
  });

  it("undoes a failed move with one rename when the moved file was edited while signing, leaving no duplicate or staged entry", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Owner",
        userEmail: "owner@example.com",
      }),
    );
    const gpgWrapper = join(fx.baseDir, "gpg-wait-move.sh");
    writeFileSync(
      gpgWrapper,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(WAIT_SIGN_SCRIPT)} "$@"\n`,
    );
    chmodSync(gpgWrapper, 0o755);

    const oldRel = "docs/note/a.md";
    const newRel = "docs/note/b.md";
    const oldFull = join(fx.repoDir, oldRel);
    const newFull = join(fx.repoDir, newRel);
    mkdirSync(dirname(oldFull), { recursive: true });
    writeFileSync(
      oldFull,
      samplePageText({ id: "P101010", title: "Move Rollback", body: "v1\n" }),
    );
    fx.git(["add", "--", oldRel]);
    fx.git(["commit", "-m", "seed a"]);

    fx.git(["config", "commit.gpgsign", "true"]);
    fx.git(["config", "gpg.program", gpgWrapper]);

    const readyFile = join(fx.baseDir, "signer-move-fail.pid");
    const opened = await openRepo(fx.repoDir, {
      gitEnv: {
        ...fx.gitEnv,
        EPILITH_SIGN_READY_FILE: readyFile,
      },
      commitTimeoutMs: 10_000,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const read1 = await repo.readPage("P101010");
    expect(read1.ok).toBe(true);
    if (!read1.ok) return;

    const pendingMove = repo.movePage("P101010", read1.value.version, newRel, {
      kind: "named",
      name: "claude/planner",
    });

    const signerPid = Number((await waitForFile(readyFile)).trim());

    // Edit b.md while signing is waiting, then fail the signature.
    const editedInB = samplePageText({
      id: "P101010",
      title: "Move Rollback",
      body: "edited in b while signing\n",
    });
    writeFileSync(newFull, editedInB);
    process.kill(signerPid, "SIGUSR2");

    const moveRes = await pendingMove;
    expect(moveRes.ok).toBe(false);
    if (!moveRes.ok) {
      expect(moveRes.error.code).toBe("COMMIT_FAILED");
      expect(moveRes.error.message).toContain(oldRel);
      expect(moveRes.error.message).toContain(newRel);
    }

    // Only the old path exists, carrying the user's edit; nothing is staged.
    expect(existsSync(oldFull)).toBe(true);
    expect(existsSync(newFull)).toBe(false);
    expect(readFileSync(oldFull, "utf8")).toBe(editedInB);
    expect(fx.git(["status", "--porcelain=v1"])).toBe(` M ${oldRel}\n`);

    // readPage works cleanly (no DUPLICATE_ID).
    const readAfter = await repo.readPage("P101010");
    expect(readAfter.ok).toBe(true);
    if (!readAfter.ok) return;
    expect(readAfter.value.path).toBe(oldRel);
    expect(readAfter.value.page.body).toBe("edited in b while signing\n");

    // Next save commits the user's edit as an outside user commit first, then the agent's change.
    fx.git(["config", "commit.gpgsign", "false"]);
    const nextSave = await repo.changePage(
      "P101010",
      readAfter.value.version,
      { body: "edited in b while signing\nagent follow-up\n" },
      { kind: "named", name: "claude/planner" },
    );
    expect(nextSave.ok && nextSave.value.changed).toBe(true);

    const recent = fx
      .git(["log", "-n", "2", "--format=%an <%ae> | %s"])
      .trim()
      .split("\n");
    expect(recent).toEqual([
      "claude/planner <claude-planner@epilith.invalid> | change note P101010: Move Rollback",
      "Owner <owner@example.com> | change note P101010 outside Epilith: Move Rollback",
    ]);
    expect(fx.git(["cat-file", "-p", `HEAD~1:${oldRel}`])).toBe(editedInB);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("");
  });

  it("keeps a created file edited while signing fails, leaves nothing staged, and reports it was not removed", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Owner",
        userEmail: "owner@example.com",
      }),
    );
    const gpgWrapper = join(fx.baseDir, "gpg-wait-create.sh");
    writeFileSync(
      gpgWrapper,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(WAIT_SIGN_SCRIPT)} "$@"\n`,
    );
    chmodSync(gpgWrapper, 0o755);

    fx.git(["config", "commit.gpgsign", "true"]);
    fx.git(["config", "gpg.program", gpgWrapper]);

    const targetRel = "docs/note/created-pending.md";
    const targetFull = join(fx.repoDir, targetRel);
    const readyFile = join(fx.baseDir, "signer-create-fail.pid");
    const opened = await openRepo(fx.repoDir, {
      gitEnv: {
        ...fx.gitEnv,
        EPILITH_SIGN_READY_FILE: readyFile,
      },
      commitTimeoutMs: 10_000,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const pendingCreate = opened.value.createPage(
      {
        type: "note",
        title: "Created Pending",
        created: "2026-12-25",
        path: targetRel,
        body: "initial create\n",
      },
      { kind: "named", name: "claude/planner" },
    );

    const signerPid = Number((await waitForFile(readyFile)).trim());

    const editedText = `${readFileSync(targetFull, "utf8")}user edit during signing\n`;
    writeFileSync(targetFull, editedText);
    process.kill(signerPid, "SIGUSR2");

    const createRes = await pendingCreate;
    expect(createRes.ok).toBe(false);
    if (!createRes.ok) {
      expect(createRes.error.code).toBe("COMMIT_FAILED");
      expect(createRes.error.message).toContain(targetRel);
      expect(createRes.error.message).toMatch(/not removed/i);
    }

    // File stays on disk with the user's edit; nothing is staged in git.
    expect(readFileSync(targetFull, "utf8")).toBe(editedText);
    expect(fx.git(["status", "--porcelain=v1", "-uall"])).toBe(
      `?? ${targetRel}\n`,
    );
  });

  it("rolls back cleanly and includes a signing hint when gpg signing fails or hangs", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const openedSeed = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(openedSeed.ok).toBe(true);
    if (!openedSeed.ok) return;

    const seeded = await openedSeed.value.createPage(
      { type: "note", title: "Signed", created: "2026-12-25", body: "v1\n" },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const pageFull = join(fx.repoDir, seeded.value.path);
    const originalText = readFileSync(pageFull, "utf8");
    writeFileSync(join(fx.repoDir, "staged.txt"), "keep\n");
    fx.git(["add", "--", "staged.txt"]);

    // Case 1: gpg.program returns error
    const failGpg = join(fx.baseDir, "fail-gpg.sh");
    writeFileSync(
      failGpg,
      "#!/bin/sh\necho 'gpg: signing failed: secret key unavailable' >&2\nexit 1\n",
    );
    chmodSync(failGpg, 0o755);
    fx.git(["config", "commit.gpgsign", "true"]);
    fx.git(["config", "gpg.program", failGpg]);

    const repoFail = await openRepo(fx.repoDir, {
      gitEnv: fx.gitEnv,
      commitTimeoutMs: 5_000,
    });
    expect(repoFail.ok).toBe(true);
    if (!repoFail.ok) return;

    const signFail = await repoFail.value.changePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { body: "v2\n" },
      { kind: "user" },
    );
    expect(signFail.ok).toBe(false);
    if (!signFail.ok) {
      expect(signFail.error.code).toBe("COMMIT_FAILED");
      expect(signFail.error.message).toMatch(/signing|approval/i);
    }
    expect(readFileSync(pageFull, "utf8")).toBe(originalText);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("A  staged.txt\n");
    expect(existsSync(join(fx.repoDir, ".git", "index.lock"))).toBe(false);

    // Case 2: gpg.program hangs beyond short commitTimeoutMs
    const hangGpg = join(fx.baseDir, "hang-gpg.sh");
    writeFileSync(hangGpg, "#!/bin/sh\nsleep 10\n");
    chmodSync(hangGpg, 0o755);
    fx.git(["config", "gpg.program", hangGpg]);

    const repoTimeout = await openRepo(fx.repoDir, {
      gitEnv: fx.gitEnv,
      commitTimeoutMs: 250,
    });
    expect(repoTimeout.ok).toBe(true);
    if (!repoTimeout.ok) return;

    const signHang = await repoTimeout.value.changePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { body: "v3\n" },
      { kind: "user" },
    );
    expect(signHang.ok).toBe(false);
    if (!signHang.ok) {
      expect(signHang.error.code).toBe("GIT_TIMEOUT");
      expect(signHang.error.message).toMatch(/approval|signing/i);
    }
    expect(readFileSync(pageFull, "utf8")).toBe(originalText);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("A  staged.txt\n");
    expect(existsSync(join(fx.repoDir, ".git", "index.lock"))).toBe(false);
  });

  it("counts a commit as success when HEAD moved and contains the change despite hitting the timeout", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const repoSeed = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(repoSeed.ok).toBe(true);
    if (!repoSeed.ok) return;

    const seeded = await repoSeed.value.createPage(
      {
        type: "note",
        title: "Slow Post Commit",
        created: "2026-12-25",
        body: "before\n",
      },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    // post-commit runs AFTER git has created the commit and moved HEAD.
    writeHook(fx.repoDir, "post-commit", "#!/bin/sh\nsleep 10\n");

    const repoShort = await openRepo(fx.repoDir, {
      gitEnv: fx.gitEnv,
      commitTimeoutMs: 250,
    });
    expect(repoShort.ok).toBe(true);
    if (!repoShort.ok) return;

    const res = await repoShort.value.changePage(
      seeded.value.page.id,
      seeded.value.page.version,
      { body: "after\n" },
      { kind: "named", name: "claude/planner" },
    );
    expect(res.ok).toBe(true);
    if (res.ok && res.value.changed) {
      expect(res.value.commit).toBe(fx.git(["rev-parse", "HEAD"]).trim());
      expect(res.value.page.body).toBe("after\n");
    }
  });
});

describe("crash recovery and multi-process concurrency", () => {
  it("recovers when a process is SIGKILLed between writing and committing by committing it as an outside edit on next save", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Owner",
        userEmail: "owner@example.com",
      }),
    );
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const seeded = await opened.value.createPage(
      { type: "note", title: "Crashable", created: "2026-12-25", body: "v1\n" },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const headBeforeCrash = fx.git(["rev-parse", "HEAD"]).trim();
    const armedFile = join(fx.baseDir, "crash-armed");
    writeFileSync(armedFile, "1");

    // One-shot pre-commit hook: runs AFTER step 6 wrote the file and BEFORE step 7 commits.
    // SIGKILLs the worker Node process and exits 1 so git aborts without committing.
    writeHook(
      fx.repoDir,
      "pre-commit",
      [
        "#!/bin/sh",
        `if [ -f ${JSON.stringify(armedFile)} ] && [ -n "$EPILITH_CRASH_TARGET_PID" ]; then`,
        `  rm -f ${JSON.stringify(armedFile)}`,
        '  kill -9 "$EPILITH_CRASH_TARGET_PID"',
        "  exit 1",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );

    const worker = spawn(
      process.execPath,
      [
        "--import",
        TS_LOADER,
        CRASH_SAVE_SCRIPT,
        fx.repoDir,
        fx.gitConfigGlobal,
        seeded.value.page.id,
        "written-before-crash\n",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitInfo = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit) => {
      worker.on("close", (code, signal) => resolveExit({ code, signal }));
    });
    expect(exitInfo.signal).toBe("SIGKILL");

    // Remove hook now that crash happened.
    unlinkSync(join(fx.repoDir, ".git", "hooks", "pre-commit"));

    // Confirm HEAD did not move, yet file on disk has the crashed write.
    expect(fx.git(["rev-parse", "HEAD"]).trim()).toBe(headBeforeCrash);
    const readAfterCrash = await opened.value.readPage(seeded.value.page.id);
    expect(readAfterCrash.ok).toBe(true);
    if (!readAfterCrash.ok) return;
    expect(readAfterCrash.value.page.body).toBe("written-before-crash\n");

    // Next save must acquire the lock, commit the crashed write as an outside user edit, then commit its own edit.
    const nextSave = await opened.value.changePage(
      seeded.value.page.id,
      readAfterCrash.value.version,
      { body: "written-before-crash\nrecovered-next\n" },
      { kind: "named", name: "claude/planner" },
    );
    expect(nextSave.ok && nextSave.value.changed).toBe(true);

    const recentCommits = fx
      .git(["log", "-n", "2", "--format=%an <%ae> | %s"])
      .trim()
      .split("\n");
    expect(recentCommits).toEqual([
      `claude/planner <claude-planner@epilith.invalid> | change note ${seeded.value.page.id}: Crashable`,
      `Owner <owner@example.com> | change note ${seeded.value.page.id} outside Epilith: Crashable`,
    ]);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("");
  });

  it("refuses to overwrite an existing file when creating via hard link", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const target = join(fx.repoDir, "docs", "existing.md");
    writeFileSync(target, "original\n");

    await expect(
      writeNewFileAtomically(target, Buffer.from("replacement\n", "utf8")),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(target, "utf8")).toBe("original\n");
  });

  it("recovers cleanly when movePage is SIGKILLed after renaming and before committing", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Owner",
        userEmail: "owner@example.com",
      }),
    );
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const seeded = await opened.value.createPage(
      {
        type: "note",
        title: "Crash Move",
        created: "2026-12-25",
        body: "move body\n",
      },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const oldRel = seeded.value.path;
    const newRel = "docs/archive/crash-moved.md";
    const headBeforeCrash = fx.git(["rev-parse", "HEAD"]).trim();
    const armedFile = join(fx.baseDir, "crash-move-armed");
    writeFileSync(armedFile, "1");

    writeHook(
      fx.repoDir,
      "pre-commit",
      [
        "#!/bin/sh",
        `if [ -f ${JSON.stringify(armedFile)} ] && [ -n "$EPILITH_CRASH_TARGET_PID" ]; then`,
        `  rm -f ${JSON.stringify(armedFile)}`,
        '  kill -9 "$EPILITH_CRASH_TARGET_PID"',
        "  exit 1",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    );

    const worker = spawn(
      process.execPath,
      [
        "--import",
        TS_LOADER,
        CRASH_MOVE_SCRIPT,
        fx.repoDir,
        fx.gitConfigGlobal,
        seeded.value.page.id,
        newRel,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitInfo = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit) => {
      worker.on("close", (code, signal) => resolveExit({ code, signal }));
    });
    expect(exitInfo.signal).toBe("SIGKILL");

    unlinkSync(join(fx.repoDir, ".git", "hooks", "pre-commit"));

    // HEAD did not move; only the renamed file exists on disk (no duplicate).
    expect(fx.git(["rev-parse", "HEAD"]).trim()).toBe(headBeforeCrash);
    expect(existsSync(join(fx.repoDir, oldRel))).toBe(false);
    expect(existsSync(join(fx.repoDir, newRel))).toBe(true);

    const readAfterCrash = await opened.value.readPage(seeded.value.page.id);
    expect(readAfterCrash.ok).toBe(true);
    if (!readAfterCrash.ok) return;
    expect(readAfterCrash.value.path).toBe(newRel);

    // Next save commits the crashed rename (removing oldRel, adding newRel) as an outside edit, then commits the new edit.
    const nextSave = await opened.value.changePage(
      seeded.value.page.id,
      readAfterCrash.value.version,
      { body: "move body\nafter recovery\n" },
      { kind: "named", name: "claude/planner" },
    );
    expect(nextSave.ok && nextSave.value.changed).toBe(true);

    const trackedUnderDocs = fx
      .git(["ls-tree", "-r", "--name-only", "HEAD", "--", "docs"])
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(trackedUnderDocs).toEqual([newRel]);

    const recentCommits = fx
      .git(["log", "-n", "2", "--format=%an <%ae> | %s"])
      .trim()
      .split("\n");
    expect(recentCommits).toEqual([
      `claude/planner <claude-planner@epilith.invalid> | change note ${seeded.value.page.id}: Crash Move`,
      `Owner <owner@example.com> | change note ${seeded.value.page.id} outside Epilith: Crash Move`,
    ]);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("");
  });

  it("handles two processes making 20 concurrent edits each to the same page (40 commits, all 40 edits kept)", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const seeded = await opened.value.createPage(
      { type: "note", title: "Shared", created: "2026-12-25", body: "" },
      { kind: "user" },
    );
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;

    const countBefore = Number(fx.git(["rev-list", "--count", "HEAD"]).trim());

    const wA = spawnSyncedWorker(CONCURRENT_EDITS_SCRIPT, [
      fx.repoDir,
      fx.gitConfigGlobal,
      seeded.value.page.id,
      "alpha",
      "20",
    ]);
    const wB = spawnSyncedWorker(CONCURRENT_EDITS_SCRIPT, [
      fx.repoDir,
      fx.gitConfigGlobal,
      seeded.value.page.id,
      "beta",
      "20",
    ]);

    await Promise.all([wA.waitReady(), wB.waitReady()]);
    wA.go();
    wB.go();

    const [resA, resB] = await Promise.all([wA.exited, wB.exited]);
    expect(resA.code, `worker alpha stderr: ${resA.stderr}`).toBe(0);
    expect(resB.code, `worker beta stderr: ${resB.stderr}`).toBe(0);

    const countAfter = Number(fx.git(["rev-list", "--count", "HEAD"]).trim());
    expect(countAfter - countBefore).toBe(40);

    const finalRead = await opened.value.readPage(seeded.value.page.id);
    expect(finalRead.ok).toBe(true);
    if (!finalRead.ok) return;

    const lines = finalRead.value.page.body.trim().split("\n");
    expect(lines).toHaveLength(40);
    for (let i = 1; i <= 20; i++) {
      expect(lines).toContain(`alpha-${i}`);
      expect(lines).toContain(`beta-${i}`);
    }
    expect(fx.git(["status", "--porcelain=v1"])).toBe("");
  }, 30_000);

  it("handles two processes concurrently creating pages with the same title so both exist", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));

    const wA = spawnSyncedWorker(CONCURRENT_CREATE_SCRIPT, [
      fx.repoDir,
      fx.gitConfigGlobal,
      "Same Title",
      "alpha",
    ]);
    const wB = spawnSyncedWorker(CONCURRENT_CREATE_SCRIPT, [
      fx.repoDir,
      fx.gitConfigGlobal,
      "Same Title",
      "beta",
    ]);

    await Promise.all([wA.waitReady(), wB.waitReady()]);
    wA.go();
    wB.go();

    const [resA, resB] = await Promise.all([wA.exited, wB.exited]);
    expect(resA.code, `worker alpha stderr: ${resA.stderr}`).toBe(0);
    expect(resB.code, `worker beta stderr: ${resB.stderr}`).toBe(0);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const listed = await opened.value.listPages();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;

    expect(listed.value.pages).toHaveLength(2);
    expect(listed.value.problems).toEqual([]);
    const paths = listed.value.pages.map((p) => p.path);
    expect(paths).toContain("docs/note/same-title.md");
    const suffixed = paths.find((p) => p !== "docs/note/same-title.md");
    expect(suffixed).toMatch(/^docs\/note\/same-title-[0-9a-z]{7}\.md$/);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("");
  });
});
