import { constants, type Dirent } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  isValidPageId,
  MAX_FILE_BYTES,
  type Page,
  type PageError,
  parsePage,
} from "../page/index.js";
import { assertDocsDirValid } from "./path.js";
import {
  type ListPagesResult,
  type PageEntry,
  type PageProblem,
  type ReadPageResult,
  type RepoError,
  type RepoResult,
  repoErr,
  repoOk,
} from "./types.js";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ScannedPage {
  readonly page: Page;
  readonly text: string;
  readonly bytes: Buffer;
  readonly mode: number;
  readonly path: string;
  readonly fullPath: string;
}

export interface DocsScanResult {
  readonly pages: readonly ScannedPage[];
  readonly problems: readonly PageProblem[];
  readonly byId: ReadonlyMap<string, ScannedPage>;
  readonly duplicates: ReadonlyMap<string, readonly ScannedPage[]>;
  readonly allIds: ReadonlySet<string>;
}

type FileReadOutcome =
  | { readonly kind: "page"; readonly scanned: ScannedPage }
  | { readonly kind: "skip" }
  | { readonly kind: "problem"; readonly error: RepoError };

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

export function pageErrorToRepoError(
  pageError: PageError,
  path?: string,
): RepoError {
  return {
    code: pageError.code === "FILE_TOO_LARGE" ? "FILE_TOO_LARGE" : "PAGE_ERROR",
    message: pageError.message,
    ...(path !== undefined ? { path } : {}),
    pageError,
  };
}

export async function readPageFileSafely(
  fullPath: string,
  relPath: string,
): Promise<FileReadOutcome> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // O_NOFOLLOW atomically refuses symlinks on the final component.
    handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isErrno(error, "ELOOP") || isErrno(error, "ENOENT")) {
      return { kind: "skip" };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      kind: "problem",
      error: {
        code: "IO_ERROR",
        message: `Could not open "${relPath}": ${detail}.`,
        path: relPath,
      },
    };
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return { kind: "skip" };
    }

    // Check file size before allocating or reading file bytes.
    if (stats.size > MAX_FILE_BYTES) {
      return {
        kind: "problem",
        error: {
          code: "FILE_TOO_LARGE",
          message: `Page file "${relPath}" is ${stats.size} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit. Reduce the file size before reading or saving.`,
          path: relPath,
        },
      };
    }

    const bytes = await handle.readFile();
    const parsed = parsePage(bytes);
    if (!parsed.ok) {
      return {
        kind: "problem",
        error: pageErrorToRepoError(parsed.error, relPath),
      };
    }

    const text = utf8Decoder.decode(bytes);
    return {
      kind: "page",
      scanned: {
        page: parsed.value,
        text,
        bytes,
        mode: stats.mode & 0o777,
        path: relPath,
        fullPath,
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      kind: "problem",
      error: {
        code: "IO_ERROR",
        message: `Could not read "${relPath}": ${detail}.`,
        path: relPath,
      },
    };
  } finally {
    await handle.close();
  }
}

async function collectMarkdownFiles(
  dirFullPath: string,
  dirRelPath: string,
  out: { fullPath: string; relPath: string }[],
): Promise<RepoResult<void>> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirFullPath, { withFileTypes: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return repoErr(
      "IO_ERROR",
      `Could not read directory "${dirRelPath}": ${detail}.`,
      { path: dirRelPath },
    );
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }

    const childFullPath = join(dirFullPath, entry.name);
    const childRelPath = `${dirRelPath}/${entry.name}`;

    if (entry.isDirectory()) {
      const sub = await collectMarkdownFiles(childFullPath, childRelPath, out);
      if (!sub.ok) {
        return sub;
      }
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push({ fullPath: childFullPath, relPath: childRelPath });
    }
  }

  return repoOk(undefined);
}

export async function scanDocs(
  repoRoot: string,
): Promise<RepoResult<DocsScanResult>> {
  const docsCheck = await assertDocsDirValid(repoRoot);
  if (!docsCheck.ok) {
    return docsCheck;
  }

  const files: { fullPath: string; relPath: string }[] = [];
  const walked = await collectMarkdownFiles(docsCheck.value, "docs", files);
  if (!walked.ok) {
    return walked;
  }

  const readable: ScannedPage[] = [];
  const problems: PageProblem[] = [];

  for (const file of files) {
    const outcome = await readPageFileSafely(file.fullPath, file.relPath);
    if (outcome.kind === "page") {
      readable.push(outcome.scanned);
    } else if (outcome.kind === "problem") {
      problems.push({
        path: file.relPath,
        error: outcome.error,
      });
    }
  }

  const groupedById = new Map<string, ScannedPage[]>();
  const allIds = new Set<string>();
  for (const item of readable) {
    allIds.add(item.page.id);
    const list = groupedById.get(item.page.id);
    if (list === undefined) {
      groupedById.set(item.page.id, [item]);
    } else {
      list.push(item);
    }
  }

  const uniquePages: ScannedPage[] = [];
  const byId = new Map<string, ScannedPage>();
  const duplicates = new Map<string, readonly ScannedPage[]>();

  for (const [id, list] of groupedById) {
    if (list.length === 1) {
      const only = list[0];
      if (only !== undefined) {
        uniquePages.push(only);
        byId.set(id, only);
      }
    } else {
      const sorted = [...list].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );
      duplicates.set(id, sorted);
      const conflictPaths = sorted.map((item) => item.path);
      const firstPath = conflictPaths[0] ?? "docs";
      problems.push({
        path: firstPath,
        paths: conflictPaths,
        error: {
          code: "DUPLICATE_ID",
          message: `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID.`,
          id,
          path: firstPath,
          paths: conflictPaths,
        },
      });
    }
  }

  uniquePages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  problems.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return repoOk({
    pages: uniquePages,
    problems,
    byId,
    duplicates,
    allIds,
  });
}

export async function listPages(
  repoRoot: string,
): Promise<RepoResult<ListPagesResult>> {
  const scanned = await scanDocs(repoRoot);
  if (!scanned.ok) {
    return scanned;
  }

  const pages: PageEntry[] = scanned.value.pages.map((item) => ({
    page: item.page,
    path: item.path,
  }));

  return repoOk({
    pages,
    problems: scanned.value.problems,
  });
}

export async function readPage(
  repoRoot: string,
  id: string,
): Promise<RepoResult<ReadPageResult>> {
  if (!isValidPageId(id)) {
    return repoErr(
      "INVALID_ID",
      `Invalid page ID "${id}": must be 7 upper-case characters from 0-9 and A-Z excluding I, L, O, and U.`,
      { id },
    );
  }

  const scanned = await scanDocs(repoRoot);
  if (!scanned.ok) {
    return scanned;
  }

  const duplicate = scanned.value.duplicates.get(id);
  if (duplicate !== undefined) {
    const conflictPaths = duplicate.map((item) => item.path);
    return repoErr(
      "DUPLICATE_ID",
      `Duplicate page ID "${id}" found in multiple files: ${conflictPaths.join(", ")}. Give each page a unique ID before reading or editing it.`,
      { id, paths: conflictPaths },
    );
  }

  const found = scanned.value.byId.get(id);
  if (found === undefined) {
    return repoErr(
      "PAGE_NOT_FOUND",
      `Page "${id}" was not found under "docs/".`,
      { id },
    );
  }

  return repoOk({
    page: found.page,
    text: found.text,
    path: found.path,
    version: found.page.version,
  });
}
