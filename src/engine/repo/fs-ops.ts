import { randomBytes } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { type RepoResult, repoErr, repoOk } from "./types.js";

const TEMP_FILE_PATTERN = /^\.epilith-.+\.tmp$/;

export function isErrno(
  error: unknown,
  code: string,
): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Returns true if anything exists at filePath, including a dangling symlink. */
export async function entryExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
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

/**
 * Atomically creates a brand-new file without ever overwriting an existing
 * target: writes and fsyncs a temp file, hard-links it to the target (which
 * fails with EEXIST if anything already exists there), then removes the temp.
 */
export async function writeNewFileAtomically(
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
  try {
    handle = await open(tmpPath, flags, openMode);
    if (mode !== undefined) {
      await handle.chmod(mode);
    }
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;

    await link(tmpPath, targetFullPath);
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Ignore secondary close error.
      }
    }
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup failure.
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

export async function ensureParentDirs(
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

export async function pruneCreatedDirs(
  createdDirs: readonly string[],
): Promise<void> {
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
