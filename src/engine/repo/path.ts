import { lstat, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { type RepoResult, repoErr, repoOk } from "./types.js";

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

/**
 * Validates a caller-supplied page path relative to the planning repo.
 * Returns the path segments under `docs/` (excluding the leading `docs`).
 */
export function validateRepoPath(
  repoPath: string,
): RepoResult<readonly string[]> {
  if (typeof repoPath !== "string" || repoPath.length === 0) {
    return repoErr(
      "INVALID_PATH",
      'Page path must be a non-empty relative path under "docs/" ending in ".md".',
    );
  }

  if (!repoPath.isWellFormed()) {
    return repoErr(
      "INVALID_PATH",
      "Page path contains unpaired UTF-16 surrogates. Provide a valid Unicode path.",
      { path: repoPath },
    );
  }

  if (hasControlChar(repoPath)) {
    return repoErr(
      "INVALID_PATH",
      "Page path must not contain control characters.",
      { path: repoPath },
    );
  }

  if (repoPath.includes("\\")) {
    return repoErr(
      "INVALID_PATH",
      'Page path must use "/" separators and must not contain backslashes.',
      { path: repoPath },
    );
  }

  if (repoPath.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(repoPath)) {
    return repoErr(
      "INVALID_PATH",
      'Page path must be relative to the repository root under "docs/", not an absolute path.',
      { path: repoPath },
    );
  }

  const segments = repoPath.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      return repoErr(
        "INVALID_PATH",
        'Page path must not contain ".." segments.',
        { path: repoPath },
      );
    }
    if (segment === ".") {
      return repoErr(
        "INVALID_PATH",
        'Page path must not contain "." segments.',
        { path: repoPath },
      );
    }
    if (segment.length === 0) {
      return repoErr(
        "INVALID_PATH",
        'Page path must not contain empty segments or a trailing "/".',
        { path: repoPath },
      );
    }
  }

  if (segments[0] !== "docs" || segments.length < 2) {
    return repoErr(
      "INVALID_PATH",
      'Page path must stay under "docs/" (for example "docs/note/example.md").',
      { path: repoPath },
    );
  }

  const innerSegments = segments.slice(1);
  for (const segment of innerSegments) {
    if (segment.startsWith(".")) {
      return repoErr(
        "INVALID_PATH",
        `Path segment "${segment}" must not start with ".".`,
        { path: repoPath },
      );
    }
    if (segment.startsWith("-")) {
      return repoErr(
        "INVALID_PATH",
        `Path segment "${segment}" must not start with "-".`,
        { path: repoPath },
      );
    }
  }

  const fileName = innerSegments[innerSegments.length - 1];
  if (fileName === undefined || !fileName.endsWith(".md")) {
    return repoErr("INVALID_PATH", 'Page path must end with ".md".', {
      path: repoPath,
    });
  }

  return repoOk(innerSegments);
}

export async function assertDocsDirValid(
  repoRoot: string,
): Promise<RepoResult<string>> {
  const docsPath = join(repoRoot, "docs");
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(docsPath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return repoErr(
        "MISSING_DOCS_DIR",
        'Repository has no "docs" folder. Create a "docs" directory at the repository root.',
        { path: "docs" },
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr("IO_ERROR", `Could not inspect "docs" folder: ${detail}.`, {
      path: "docs",
    });
  }

  if (stats.isSymbolicLink()) {
    return repoErr(
      "SYMLINK_NOT_ALLOWED",
      'The "docs" folder must be a real directory, not a symbolic link.',
      { path: "docs" },
    );
  }

  if (!stats.isDirectory()) {
    return repoErr(
      "MISSING_DOCS_DIR",
      '"docs" exists in the repository but is not a directory.',
      { path: "docs" },
    );
  }

  return repoOk(docsPath);
}

/**
 * Validates a caller-supplied path under `docs/` and verifies that no existing
 * component along the path is a symlink or escapes `<repoRoot>/docs`.
 */
export async function resolveSafeDocsPath(
  repoRoot: string,
  repoPath: string,
): Promise<
  RepoResult<{
    readonly fullPath: string;
    readonly segments: readonly string[];
  }>
> {
  const parsed = validateRepoPath(repoPath);
  if (!parsed.ok) {
    return parsed;
  }

  const docsCheck = await assertDocsDirValid(repoRoot);
  if (!docsCheck.ok) {
    return docsCheck;
  }

  const realDocsDir = await realpath(docsCheck.value);
  const innerSegments = parsed.value;
  let currentPath = docsCheck.value;
  let deepestExisting = docsCheck.value;

  for (let i = 0; i < innerSegments.length; i++) {
    const segment = innerSegments[i];
    if (segment === undefined) {
      continue;
    }
    currentPath = join(currentPath, segment);
    const isLast = i === innerSegments.length - 1;

    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(currentPath);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        // Remaining path components do not exist yet.
        break;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return repoErr(
        "IO_ERROR",
        `Could not inspect path "${repoPath}": ${detail}.`,
        { path: repoPath },
      );
    }

    if (stats.isSymbolicLink()) {
      const offending = ["docs", ...innerSegments.slice(0, i + 1)].join("/");
      return repoErr(
        "SYMLINK_NOT_ALLOWED",
        `Path "${repoPath}" crosses symbolic link "${offending}", which is not allowed.`,
        { path: repoPath },
      );
    }

    if (!isLast && !stats.isDirectory()) {
      const offending = ["docs", ...innerSegments.slice(0, i + 1)].join("/");
      return repoErr(
        "INVALID_PATH",
        `Parent path "${offending}" is not a directory.`,
        { path: repoPath },
      );
    }

    deepestExisting = currentPath;
  }

  const realDeepest = await realpath(deepestExisting);
  if (
    realDeepest !== realDocsDir &&
    !realDeepest.startsWith(`${realDocsDir}${sep}`)
  ) {
    return repoErr(
      "SYMLINK_NOT_ALLOWED",
      `Path "${repoPath}" resolves outside the repository "docs" folder.`,
      { path: repoPath },
    );
  }

  return repoOk({
    fullPath: join(docsCheck.value, ...innerSegments),
    segments: innerSegments,
  });
}

/**
 * Checks whether a target path under `docs/` already exists or collides with
 * an existing entry differing only in upper/lower case.
 */
export async function checkTargetPathAvailable(
  repoRoot: string,
  repoPath: string,
): Promise<RepoResult<void>> {
  const resolved = await resolveSafeDocsPath(repoRoot, repoPath);
  if (!resolved.ok) {
    return resolved;
  }

  const segments = resolved.value.segments;
  let currentDir = join(repoRoot, "docs");

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === undefined) {
      continue;
    }
    const isLast = i === segments.length - 1;

    let entries: string[];
    try {
      entries = await readdir(currentDir);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        return repoOk(undefined);
      }
      const detail = error instanceof Error ? error.message : String(error);
      return repoErr(
        "IO_ERROR",
        `Could not read directory while checking "${repoPath}": ${detail}.`,
        { path: repoPath },
      );
    }

    const lower = segment.toLowerCase();
    const match = entries.find((entry) => entry.toLowerCase() === lower);

    if (isLast) {
      if (match !== undefined) {
        const existingPath = ["docs", ...segments.slice(0, i), match].join("/");
        if (match === segment) {
          return repoErr(
            "PATH_EXISTS",
            `Target path "${repoPath}" already exists. Choose a different path.`,
            { path: repoPath },
          );
        }
        return repoErr(
          "PATH_EXISTS",
          `Target path "${repoPath}" conflicts with existing path "${existingPath}" differing only in letter case. Choose a different path.`,
          { path: repoPath, paths: [repoPath, existingPath] },
        );
      }
      return repoOk(undefined);
    }

    if (match === undefined) {
      return repoOk(undefined);
    }

    if (match !== segment) {
      const existingDir = ["docs", ...segments.slice(0, i), match].join("/");
      return repoErr(
        "PATH_EXISTS",
        `Target path "${repoPath}" conflicts with existing folder "${existingDir}" differing only in letter case. Use matching folder case or choose another path.`,
        { path: repoPath, paths: [repoPath, existingDir] },
      );
    }

    currentDir = join(currentDir, segment);
  }

  return repoOk(undefined);
}
