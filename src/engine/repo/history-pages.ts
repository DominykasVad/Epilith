import type { DocsHistory, HistoryCommit } from "./history-git.js";
import type { PageVersion, PageVersionKind, VersionWriter } from "./types.js";

const NAMED_WRITER_DOMAIN = "@epilith.invalid";
const RESTORED_FROM_PATTERN =
  /^Restored-From: ([0-9a-f]{64}|[0-9a-f]{40})[ \t\r]*$/m;

export interface FollowedVersion {
  readonly version: PageVersion;
  /** The last known type if this version has no readable header. */
  readonly type: string;
  /** The content after the commit; null for a deletion. */
  readonly blob: string | null;
  /** The content before the commit, for a deletion. */
  readonly deletedBlob: string | null;
}

export interface FollowedPages {
  /** The versions of every page that ever existed, newest first, by page ID. */
  readonly versions: ReadonlyMap<string, readonly FollowedVersion[]>;
  /** The page that a blob at a path belongs to, even if it isn't readable. */
  ownerOf(path: string, blob: string): PageOwner | null;
}

export interface PageOwner {
  readonly id: string;
  readonly type: string;
  readonly title: string;
}

interface Side {
  readonly path: string;
  readonly blob: string;
  readonly owner: PageOwner;
}

interface AfterSide extends Side {
  /** The page was at this same path before the commit. */
  readonly samePath: boolean;
}

/** What one commit did to the files of one page. */
interface PageChange {
  readonly after: AfterSide[];
  /** Files that belonged to the page and no longer do. */
  readonly gone: Side[];
}

function writerOf(commit: HistoryCommit): VersionWriter {
  return {
    kind: commit.authorEmail.endsWith(NAMED_WRITER_DOMAIN) ? "named" : "user",
    name: commit.authorName,
  };
}

function restoredFrom(message: string): string | null {
  const paragraphs = message.trimEnd().split(/\r?\n(?:[ \t]*\r?\n)+/);
  return RESTORED_FROM_PATTERN.exec(paragraphs.at(-1) ?? "")?.[1] ?? null;
}

function kindOf(
  commit: HistoryCommit,
  isMerge: boolean,
  after: AfterSide,
  gone: Side | undefined,
): PageVersionKind {
  if (isMerge) {
    return { kind: "merged" };
  }
  if (!after.samePath && gone !== undefined) {
    return { kind: "moved", fromPath: gone.path };
  }
  const source = restoredFrom(commit.message);
  if (source !== null) {
    return { kind: "restored", restoredFrom: source };
  }
  return { kind: after.samePath ? "changed" : "created" };
}

/** Sorts the changes of all commits by page. Pages are followed by their ID. */
export function followPages(history: DocsHistory): FollowedPages {
  // Unreadable content has no ID of its own: it belongs to the page that was at
  // its path. Remembered per path and blob, not per path alone, because the
  // commits of parallel branches arrive interleaved.
  const unreadableOwners = new Map<string, PageOwner>();
  const versions = new Map<string, FollowedVersion[]>();

  const findOwner = (path: string, blob: string): PageOwner | null => {
    const info = history.blobs.get(blob);
    return info?.readable === true
      ? info
      : (unreadableOwners.get(`${path}\0${blob}`) ?? null);
  };

  for (const commit of history.commits.toReversed()) {
    const isMerge = commit.changes.some((change) => change.before.length > 1);
    const pages = new Map<string, PageChange>();
    const pageChange = (id: string): PageChange => {
      const existing = pages.get(id) ?? { after: [], gone: [] };
      pages.set(id, existing);
      return existing;
    };

    for (const { path, before, after } of commit.changes) {
      const owners = before.map((blob) =>
        blob === null ? null : findOwner(path, blob),
      );
      const known = owners.find((owner) => owner !== null) ?? null;

      if (after !== null && history.blobs.get(after)?.readable !== true) {
        const key = `${path}\0${after}`;
        if (known === null) {
          unreadableOwners.delete(key);
        } else {
          unreadableOwners.set(key, known);
        }
      }

      const owner = after === null ? null : findOwner(path, after);
      if (after !== null && owner !== null) {
        pageChange(owner.id).after.push({
          path,
          blob: after,
          owner,
          samePath: owners.some((old) => old?.id === owner.id),
        });
      }

      // If a parent of a merge no longer had the page here, it was that branch
      // that moved or deleted it, not the merge.
      const oldBlob = before[0];
      if (
        known !== null &&
        known.id !== owner?.id &&
        oldBlob !== undefined &&
        oldBlob !== null &&
        owners.every((old) => old?.id === known.id)
      ) {
        pageChange(known.id).gone.push({
          path,
          blob: oldBlob,
          owner: known,
        });
      }
    }

    for (const [id, { after, gone }] of pages) {
      // One entry per commit, also if someone copied a file with its ID.
      const kept = after.find((side) => side.samePath) ?? after[0];
      const shown = kept ?? gone[0];
      if (shown === undefined) {
        continue;
      }
      const info = kept && history.blobs.get(kept.blob);
      const version: PageVersion = {
        ...(kept === undefined
          ? { kind: "deleted" }
          : kindOf(commit, isMerge, kept, gone[0])),
        commit: commit.commit,
        date: commit.date,
        subject: commit.subject,
        writer: writerOf(commit),
        path: shown.path,
        title: shown.owner.title,
        version: info?.version ?? null,
        readable: info?.readable ?? false,
      };
      const list = versions.get(id) ?? [];
      versions.set(id, list);
      list.push({
        version,
        type: shown.owner.type,
        blob: kept?.blob ?? null,
        deletedBlob: kept === undefined ? shown.blob : null,
      });
    }
  }

  for (const list of versions.values()) {
    list.reverse();
  }
  return { versions, ownerOf: findOwner };
}
