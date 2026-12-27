import type { RepoContext } from "./git-commit.js";
import { type DocsState, readDocsState } from "./history.js";
import { type DeletedPage, type RepoResult, repoOk } from "./types.js";

/** Null if the page is on disk, also if its header is broken, or unknown. */
export function findDeletedPage(
  state: DocsState,
  id: string,
): DeletedPage | null {
  const versions = state.pages.versions.get(id) ?? [];
  const newest = versions[0];
  const files = state.filesAtHead.get(id) ?? [];
  if (
    newest === undefined ||
    state.scan.allIds.has(id) ||
    files.some((file) => file.problem !== null)
  ) {
    return null;
  }

  const lastReadableCommit =
    versions.find((item) => item.version.readable)?.version.commit ?? null;
  const atHead = files[0];
  if (atHead !== undefined) {
    const { type, title, path } = atHead;
    return { id, type, title, path, lastReadableCommit, committed: false };
  }

  // Not always the newest entry: a parallel branch may have changed the page.
  const deletion = versions.find((item) => item.version.kind === "deleted");
  const last = deletion ?? newest;
  return {
    id,
    type: last.type,
    title: last.version.title,
    path: last.version.path,
    lastReadableCommit,
    committed: true,
    ...(deletion !== undefined
      ? {
          deletion: {
            commit: deletion.version.commit,
            date: deletion.version.date,
            writer: deletion.version.writer,
          },
        }
      : {}),
  };
}

export async function listDeletedPages(
  ctx: RepoContext,
): Promise<RepoResult<readonly DeletedPage[]>> {
  const state = await readDocsState(ctx);
  if (!state.ok) {
    return state;
  }

  // By place in the history, because the date in a commit can be anything.
  const places = new Map(
    state.value.history.commits.map(({ commit }, index) => [commit, index]),
  );
  const placeOf = (page: DeletedPage): number => {
    if (!page.committed) {
      return -1;
    }
    const commit = page.deletion?.commit ?? page.lastReadableCommit;
    return (commit !== null ? places.get(commit) : undefined) ?? places.size;
  };

  const deleted: DeletedPage[] = [];
  for (const id of state.value.pages.versions.keys()) {
    const page = findDeletedPage(state.value, id);
    if (page !== null) {
      deleted.push(page);
    }
  }
  return repoOk(deleted.sort((a, b) => placeOf(a) - placeOf(b)));
}
