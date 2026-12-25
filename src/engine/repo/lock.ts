import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { type RepoResult, repoErr, repoOk } from "./types.js";

export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

export interface RepoLockOptions {
  readonly timeoutMs?: number;
}

export interface RepoLockHandle {
  readonly lockPath: string;
  release(): void;
}

const inProcessHeld = new Set<string>();
const inProcessWaiters = new Map<string, Set<() => void>>();

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === "number") {
    const primary = errcode & 0xff;
    if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) {
      return true;
    }
  }
  const message = (error as { message?: unknown }).message;
  if (typeof message === "string") {
    return /database is locked|database table is locked/i.test(message);
  }
  return false;
}

function releaseInProcess(lockPath: string): void {
  inProcessHeld.delete(lockPath);
  const waiters = inProcessWaiters.get(lockPath);
  if (waiters === undefined || waiters.size === 0) {
    return;
  }
  const next = waiters.values().next().value;
  if (next !== undefined) {
    waiters.delete(next);
    if (waiters.size === 0) {
      inProcessWaiters.delete(lockPath);
    }
    next();
  }
}

async function acquireInProcess(
  lockPath: string,
  deadline: number,
): Promise<boolean> {
  while (inProcessHeld.has(lockPath)) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return false;
    }

    await new Promise<void>((resolve) => {
      let waiters = inProcessWaiters.get(lockPath);
      if (waiters === undefined) {
        waiters = new Set<() => void>();
        inProcessWaiters.set(lockPath, waiters);
      }

      const onNotify = (): void => {
        clearTimeout(timer);
        resolve();
      };

      const timer = setTimeout(() => {
        waiters?.delete(onNotify);
        if (waiters !== undefined && waiters.size === 0) {
          inProcessWaiters.delete(lockPath);
        }
        resolve();
      }, remainingMs);

      waiters.add(onNotify);
    });
  }

  inProcessHeld.add(lockPath);
  return true;
}

export async function acquireRepoLock(
  gitCommonDir: string,
  options?: RepoLockOptions,
): Promise<RepoResult<RepoLockHandle>> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return repoErr(
      "LOCK_ERROR",
      "Lock timeout must be a positive number of milliseconds.",
    );
  }

  let canonicalCommonDir: string;
  try {
    canonicalCommonDir = await realpath(gitCommonDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr(
      "LOCK_ERROR",
      `Could not locate git common directory for locking: ${detail}.`,
    );
  }

  const lockPath = join(canonicalCommonDir, "epilith", "lock.db");
  const deadline = Date.now() + timeoutMs;

  const gotInProcess = await acquireInProcess(lockPath, deadline);
  if (!gotInProcess) {
    return repoErr(
      "LOCK_TIMEOUT",
      `Timed out after ${timeoutMs}ms waiting for another Epilith save in this process to finish. Try again shortly.`,
      { path: lockPath },
    );
  }

  let db: DatabaseSync | undefined;
  try {
    await mkdir(dirname(lockPath), { recursive: true });
    db = new DatabaseSync(lockPath);
    // Keep SQLite non-blocking so retries happen in JavaScript with async pauses.
    db.exec("PRAGMA busy_timeout = 0;");

    let pauseMs = 10;
    while (true) {
      try {
        db.exec("BEGIN EXCLUSIVE;");
        break;
      } catch (error) {
        if (!isSqliteBusyError(error)) {
          throw error;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          db.close();
          db = undefined;
          releaseInProcess(lockPath);
          return repoErr(
            "LOCK_TIMEOUT",
            `Timed out after ${timeoutMs}ms waiting for the repository lock at "${lockPath}". Another Epilith process may be saving; try again shortly.`,
            { path: lockPath },
          );
        }
        const jitter = Math.floor(Math.random() * 8);
        await delay(Math.min(pauseMs + jitter, remainingMs));
        pauseMs = Math.min(pauseMs * 2, 50);
      }
    }
  } catch (error) {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore secondary close error.
      }
    }
    releaseInProcess(lockPath);
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr(
      "LOCK_ERROR",
      `Could not acquire repository lock at "${lockPath}": ${detail}.`,
      { path: lockPath },
    );
  }

  const activeDb = db;
  let released = false;
  return repoOk({
    lockPath,
    release() {
      if (released) {
        return;
      }
      released = true;
      try {
        activeDb.exec("ROLLBACK;");
      } catch {
        // Ignore if the transaction is no longer active.
      } finally {
        try {
          activeDb.close();
        } catch {
          // Ignore close failure after unlock.
        }
        releaseInProcess(lockPath);
      }
    },
  });
}

export async function withRepoLock<T>(
  gitCommonDir: string,
  fn: () => Promise<RepoResult<T>>,
  options?: RepoLockOptions,
): Promise<RepoResult<T>> {
  const acquired = await acquireRepoLock(gitCommonDir, options);
  if (!acquired.ok) {
    return acquired;
  }

  try {
    return await fn();
  } finally {
    acquired.value.release();
  }
}
