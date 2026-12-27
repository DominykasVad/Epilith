import { gitStderrText, runGit } from "../git/index.js";
import { MAX_FILE_BYTES, pageVersion, parsePage } from "../page/index.js";
import type { RepoContext } from "./git-commit.js";
import { type RepoResult, repoErr, repoOk } from "./types.js";

const COMMITS_PER_PORTION = 5_000;
const BLOB_BYTES_PER_PORTION = 16 * 1024 * 1024;

const COMMIT_FIELDS = ["%H", "%aI", "%an", "%ae", "%s", "%B"] as const;
const NUL = 0;
const NEWLINE = 0x0a;
const COLON = 0x3a;

/** One changed `*.md` file. A side is null where no regular file exists. */
export interface FileChange {
  readonly path: string;
  /** Blob in each parent: one for an ordinary commit, several for a merge. */
  readonly before: readonly (string | null)[];
  readonly after: string | null;
}

export interface HistoryCommit {
  readonly commit: string;
  readonly date: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly subject: string;
  readonly message: string;
  readonly changes: readonly FileChange[];
}

export type BlobInfo =
  | {
      readonly readable: true;
      readonly id: string;
      readonly type: string;
      readonly title: string;
      readonly version: string;
    }
  /** `version` is null for a blob over the size limit, which is never read. */
  | { readonly readable: false; readonly version: string | null };

export interface DocsHistory {
  /** Newest first; a commit always comes before its parents. */
  readonly commits: readonly HistoryCommit[];
  readonly blobs: ReadonlyMap<string, BlobInfo>;
  /** The commit that was HEAD, or null in a repo without commits. */
  readonly head: string | null;
  readonly shallow: boolean;
}

export async function gitOutput(
  ctx: RepoContext,
  args: readonly string[],
  input?: string,
): Promise<RepoResult<Buffer>> {
  const result = await runGit(args, {
    cwd: ctx.root,
    ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
    ...(input !== undefined ? { input } : {}),
  });
  if (!result.ok) {
    return repoErr("GIT_ERROR", result.error.message);
  }
  if (result.value.timedOut) {
    return repoErr(
      "GIT_TIMEOUT",
      "Timed out while reading the history of the planning repository. Try again when the computer is less busy.",
    );
  }
  if (result.value.exitCode !== 0) {
    const gitMessage = gitStderrText(result.value);
    return repoErr(
      "GIT_ERROR",
      `Could not read the history of the planning repository: ${gitMessage}. Run \`git fsck\` there to check it.`,
      { gitMessage },
    );
  }
  return repoOk(result.value.stdout);
}

function unexpectedOutput(command: string): RepoResult<never> {
  return repoErr(
    "GIT_ERROR",
    `Could not understand the output of \`git ${command}\`. Run \`git fsck\` in the planning repository to check it.`,
  );
}

function isPagePath(path: string): boolean {
  const segments = path.split("/");
  return (
    segments.length > 1 &&
    segments[0] === "docs" &&
    path.endsWith(".md") &&
    !segments.some((segment) => segment.startsWith("."))
  );
}

/** Reads one `:<modes> <blobs> <status>` record; null if it is no page change. */
function parseChange(record: string, path: string): FileChange | null {
  const parents = record.lastIndexOf(":") + 1;
  const parts = record.slice(parents).split(" ");
  const sides: (string | null)[] = [];
  for (let i = 0; i <= parents; i++) {
    // 100644 and 100755; not symlinks (120000), submodules (160000) or absent.
    const isRegularFile = parts[i]?.startsWith("100") === true;
    sides.push(isRegularFile ? (parts[parents + 1 + i] ?? null) : null);
  }
  const after = sides.pop() ?? null;
  // The same content on both sides means only the file mode changed.
  if (!isPagePath(path) || sides.includes(after)) {
    return null;
  }
  return { path, before: sides, after };
}

function parseCommits(output: Buffer): HistoryCommit[] | null {
  const commits: HistoryCommit[] = [];
  let position = 0;

  const nextField = (): string | null => {
    const end = output.indexOf(NUL, position);
    if (end === -1) {
      return null;
    }
    const field = output.toString("utf8", position, end);
    position = end + 1;
    return field;
  };

  while (position < output.length) {
    const fields: string[] = [];
    for (const _ of COMMIT_FIELDS) {
      const field = nextField();
      if (field === null) {
        return null;
      }
      fields.push(field);
    }
    const [
      commit = "",
      date = "",
      authorName = "",
      authorEmail = "",
      subject = "",
      message = "",
    ] = fields;

    // Git separates fields and changes by a newline, for merges by a NUL.
    while (output[position] === NEWLINE || output[position] === NUL) {
      position++;
    }

    const changes: FileChange[] = [];
    while (output[position] === COLON) {
      const record = nextField();
      const path = nextField();
      if (record === null || path === null) {
        return null;
      }
      const change = parseChange(record, path);
      if (change !== null) {
        changes.push(change);
      }
    }

    if (changes.length > 0) {
      commits.push({
        commit,
        date,
        authorName,
        authorEmail,
        subject,
        message,
        changes,
      });
    }
  }
  return commits;
}

async function readCommits(
  ctx: RepoContext,
  head: string,
): Promise<RepoResult<HistoryCommit[]>> {
  const listed = await gitOutput(ctx, ["rev-list", "--topo-order", head]);
  if (!listed.ok) {
    return listed;
  }
  const hashes = listed.value.toString("latin1").trimEnd().split("\n");

  const commits: HistoryCommit[] = [];
  for (let i = 0; i < hashes.length; i += COMMITS_PER_PORTION) {
    const portion = hashes.slice(i, i + COMMITS_PER_PORTION);
    const output = await gitOutput(
      ctx,
      [
        "-c",
        "i18n.logOutputEncoding=UTF-8",
        "diff-tree",
        "--stdin",
        "--root",
        "-r",
        "-c",
        "--no-renames",
        "--raw",
        "-z",
        "--no-abbrev",
        `--format=${COMMIT_FIELDS.join("%x00")}`,
        "--",
        "docs",
      ],
      `${portion.join("\n")}\n`,
    );
    if (!output.ok) {
      return output;
    }
    const parsed = parseCommits(output.value);
    if (parsed === null) {
      return unexpectedOutput("diff-tree");
    }
    for (const commit of parsed) {
      commits.push(commit);
    }
  }
  return repoOk(commits);
}

/** Reads whole blobs. `hashes` must come from git, never from a caller. */
export async function readBlobs(
  ctx: RepoContext,
  hashes: readonly string[],
): Promise<RepoResult<Map<string, Buffer>>> {
  const output = await gitOutput(
    ctx,
    ["cat-file", "--batch", "--buffer"],
    `${hashes.join("\n")}\n`,
  );
  if (!output.ok) {
    return output;
  }

  const blobs = new Map<string, Buffer>();
  let position = 0;
  for (const hash of hashes) {
    const headerEnd = output.value.indexOf(NEWLINE, position);
    const header = output.value.toString("latin1", position, headerEnd);
    const [name, type, size] = header.split(" ");
    const start = headerEnd + 1;
    const end = start + Number(size);
    if (
      headerEnd === -1 ||
      name !== hash ||
      type !== "blob" ||
      !(end < output.value.length)
    ) {
      return unexpectedOutput("cat-file --batch");
    }
    blobs.set(hash, output.value.subarray(start, end));
    position = end + 1;
  }
  return repoOk(blobs);
}

function describeBlob(bytes: Buffer): BlobInfo {
  const parsed = parsePage(bytes);
  if (!parsed.ok) {
    return { readable: false, version: pageVersion(bytes) };
  }
  const { id, type, title, version } = parsed.value;
  return { readable: true, id, type, title, version };
}

async function describeBlobs(
  ctx: RepoContext,
  hashes: readonly string[],
): Promise<RepoResult<Map<string, BlobInfo>>> {
  const infos = new Map<string, BlobInfo>();
  if (hashes.length === 0) {
    return repoOk(infos);
  }

  const checked = await gitOutput(
    ctx,
    ["cat-file", "--batch-check", "--buffer"],
    `${hashes.join("\n")}\n`,
  );
  if (!checked.ok) {
    return checked;
  }

  let portion: string[] = [];
  let portionBytes = 0;
  const readPortion = async (): Promise<RepoResult<void>> => {
    if (portion.length > 0) {
      const blobs = await readBlobs(ctx, portion);
      if (!blobs.ok) {
        return blobs;
      }
      for (const [hash, bytes] of blobs.value) {
        infos.set(hash, describeBlob(bytes));
      }
    }
    portion = [];
    portionBytes = 0;
    return repoOk(undefined);
  };

  for (const line of checked.value.toString("latin1").trimEnd().split("\n")) {
    const [hash, type, rawSize] = line.split(" ");
    const size = Number(rawSize);
    if (hash === undefined || type !== "blob" || !Number.isInteger(size)) {
      return unexpectedOutput("cat-file --batch-check");
    }
    if (size > MAX_FILE_BYTES) {
      infos.set(hash, { readable: false, version: null });
      continue;
    }
    if (portionBytes + size > BLOB_BYTES_PER_PORTION) {
      const read = await readPortion();
      if (!read.ok) {
        return read;
      }
    }
    portion.push(hash);
    portionBytes += size;
  }

  const read = await readPortion();
  return read.ok ? repoOk(infos) : read;
}

async function resolveHead(
  ctx: RepoContext,
): Promise<RepoResult<string | null>> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
    cwd: ctx.root,
    ...(ctx.gitEnv !== undefined ? { env: ctx.gitEnv } : {}),
  });
  if (result.ok && !result.value.timedOut && result.value.exitCode === 1) {
    return repoOk(null);
  }
  if (!result.ok || result.value.timedOut || result.value.exitCode !== 0) {
    return repoErr(
      "GIT_ERROR",
      "Could not find the current commit of the planning repository. Run `git status` there to check it.",
    );
  }
  return repoOk(result.value.stdout.toString("latin1").trim());
}

/** Reads every change to every page file under `docs/`, straight from git. */
export async function readDocsHistory(
  ctx: RepoContext,
): Promise<RepoResult<DocsHistory>> {
  const head = await resolveHead(ctx);
  if (!head.ok) {
    return head;
  }
  if (head.value === null) {
    return repoOk({
      commits: [],
      blobs: new Map(),
      head: null,
      shallow: false,
    });
  }

  const shallow = await gitOutput(ctx, [
    "rev-parse",
    "--is-shallow-repository",
  ]);
  if (!shallow.ok) {
    return shallow;
  }

  const commits = await readCommits(ctx, head.value);
  if (!commits.ok) {
    return commits;
  }

  const hashes = new Set<string>();
  for (const { changes } of commits.value) {
    for (const change of changes) {
      for (const blob of [...change.before, change.after]) {
        if (blob !== null) {
          hashes.add(blob);
        }
      }
    }
  }
  const blobs = await describeBlobs(ctx, [...hashes]);
  if (!blobs.ok) {
    return blobs;
  }

  return repoOk({
    commits: commits.value,
    blobs: blobs.value,
    head: head.value,
    shallow: shallow.value.toString("latin1").trim() === "true",
  });
}
