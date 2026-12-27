import { parsePage } from "../page/index.js";
import { listDeletedPages } from "./deleted.js";
import type { RepoContext } from "./git-commit.js";
import { readPageVersion } from "./history.js";
import { restorePageText } from "./restore.js";
import {
  type ChangePageResult,
  type RepoResult,
  type RestorePageOptions,
  repoErr,
} from "./types.js";
import type { Writer } from "./writer.js";

export async function restorePage(
  ctx: RepoContext,
  id: string,
  commit: string,
  baseVersion: string | null,
  writer: Writer,
  options: RestorePageOptions = {},
): Promise<RepoResult<ChangePageResult>> {
  const old = await readPageVersion(ctx, id, commit);
  if (!old.ok) {
    return old;
  }
  if (!old.value.readable) {
    const parsed = parsePage(old.value.bytes);
    const why = parsed.ok ? "" : ` ${parsed.error.message}`;
    return repoErr(
      "PAGE_ERROR",
      `The version of page "${id}" in commit ${commit} can't be restored, because it isn't a valid page.${why} Use another version.`,
      {
        id,
        path: old.value.path,
        ...(parsed.ok ? {} : { pageError: parsed.error }),
      },
    );
  }

  let path = options.path;
  if (path === undefined && baseVersion === null) {
    // Not found if the page isn't deleted; restorePageText explains that.
    const deleted = await listDeletedPages(ctx);
    if (!deleted.ok) {
      return deleted;
    }
    path = deleted.value.find((page) => page.id === id)?.path;
  }

  return restorePageText(ctx, {
    id,
    bytes: Buffer.from(old.value.text, "utf8"),
    // The history only recognizes the hash as git writes it.
    restoredFrom: commit.toLowerCase(),
    baseVersion,
    writer,
    ...(path !== undefined ? { path } : {}),
  });
}
