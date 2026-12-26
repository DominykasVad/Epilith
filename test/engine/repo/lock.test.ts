import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireRepoLock,
  openRepo,
  withRepoLock,
} from "../../../src/engine/repo/index.js";
import { createTestRepo, type TestRepoFixture } from "./helpers.js";

const SCRIPTS_DIR = resolve("test/engine/repo/scripts");
const TS_LOADER = join(SCRIPTS_DIR, "ts-loader.mjs");
const HOLD_LOCK_SCRIPT = join(SCRIPTS_DIR, "hold-lock.ts");

const fixtures: TestRepoFixture[] = [];

function trackFixture(fixture: TestRepoFixture): TestRepoFixture {
  fixtures.push(fixture);
  return fixture;
}

function spawnLockHolder(gitCommonDir: string) {
  const child = spawn(
    process.execPath,
    ["--import", TS_LOADER, HOLD_LOCK_SCRIPT, gitCommonDir],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let stdoutBuffer = "";
  let stderrBuffer = "";
  const waiters: Array<{
    readonly expected: string;
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
  }> = [];

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w !== undefined && stdoutBuffer.includes(w.expected)) {
        waiters.splice(i, 1);
        w.resolve();
      }
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString("utf8");
  });

  child.on("exit", (code, signal) => {
    while (waiters.length > 0) {
      const w = waiters.pop();
      w?.reject(
        new Error(
          `Child exited (code=${String(code)}, signal=${String(signal)}) before "${w.expected}". stderr=${stderrBuffer}`,
        ),
      );
    }
  });

  const waitForLine = (expected: string): Promise<void> => {
    if (stdoutBuffer.includes(expected)) {
      return Promise.resolve();
    }
    return new Promise((resolveWait, rejectWait) => {
      waiters.push({ expected, resolve: resolveWait, reject: rejectWait });
    });
  };

  return { child, waitForLine };
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

describe("per-repo SQLite lock", () => {
  it("serializes concurrent operations inside the same process and releases on error", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const runTask = (name: string) =>
      withRepoLock(opened.value.gitCommonDir, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${name}`);
        await delay(40);
        events.push(`end:${name}`);
        active--;
        return { ok: true as const, value: name };
      });

    const [a, b] = await Promise.all([runTask("A"), runTask("B")]);
    expect(a.ok && b.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(
      JSON.stringify(events) ===
        JSON.stringify(["start:A", "end:A", "start:B", "end:B"]) ||
        JSON.stringify(events) ===
          JSON.stringify(["start:B", "end:B", "start:A", "end:A"]),
    ).toBe(true);

    // Lock must be released even if the callback throws.
    await expect(
      withRepoLock(opened.value.gitCommonDir, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    const afterError = await acquireRepoLock(opened.value.gitCommonDir, {
      timeoutMs: 500,
    });
    expect(afterError.ok).toBe(true);
    if (afterError.ok) {
      afterError.value.release();
    }
  });

  it("blocks another process across worktrees, times out cleanly, and keeps the event loop responsive", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const wtDir = join(fx.baseDir, "wt");
    fx.git(["worktree", "add", "-b", "wt-lock", wtDir]);
    mkdirSync(join(wtDir, "docs"), { recursive: true });

    const mainRepo = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    const wtRepo = await openRepo(wtDir, { gitEnv: fx.gitEnv });
    expect(mainRepo.ok && wtRepo.ok).toBe(true);
    if (!mainRepo.ok || !wtRepo.ok) return;

    expect(mainRepo.value.gitCommonDir).toBe(wtRepo.value.gitCommonDir);

    const holder = spawnLockHolder(mainRepo.value.gitCommonDir);
    try {
      await holder.waitForLine("LOCKED");

      // While child holds lock, acquiring from the worktree must time out without blocking the event loop.
      let ticks = 0;
      const ticker = setInterval(() => {
        ticks++;
      }, 15);

      const timedOut = await acquireRepoLock(wtRepo.value.gitCommonDir, {
        timeoutMs: 150,
      });
      clearInterval(ticker);

      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) {
        expect(timedOut.error.code).toBe("LOCK_TIMEOUT");
      }
      expect(ticks).toBeGreaterThan(0);

      // Start acquiring and release the child lock via stdin signal.
      const pendingAcquire = acquireRepoLock(wtRepo.value.gitCommonDir, {
        timeoutMs: 5_000,
      });
      holder.child.stdin.write("RELEASE\n");
      await holder.waitForLine("RELEASED");

      const acquired = await pendingAcquire;
      expect(acquired.ok).toBe(true);
      if (acquired.ok) {
        acquired.value.release();
      }
    } finally {
      holder.child.kill("SIGKILL");
    }
  });

  it("frees the lock immediately when the holding process is killed with SIGKILL", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const holder = spawnLockHolder(opened.value.gitCommonDir);
    await holder.waitForLine("LOCKED");

    const blocked = await acquireRepoLock(opened.value.gitCommonDir, {
      timeoutMs: 80,
    });
    expect(blocked.ok).toBe(false);

    const exited = new Promise<void>((resolveExit) => {
      holder.child.once("exit", () => resolveExit());
    });
    holder.child.kill("SIGKILL");
    await exited;

    const recovered = await acquireRepoLock(opened.value.gitCommonDir, {
      timeoutMs: 2_000,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      recovered.value.release();
    }
  });
});
