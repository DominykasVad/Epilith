import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  openRepo,
  type PageHistoryResult,
  type PageVersion,
  type Repo,
  type RepoResult,
} from "../../../src/engine/repo/index.js";
import { createTestRepo, type TestRepoFixture } from "./helpers.js";

export const PLANNER = { kind: "named", name: "claude/planner" } as const;

export function must<T>(result: RepoResult<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

export interface HistoryFixture extends TestRepoFixture {
  readonly repo: Repo;
  /** Writes files (null removes one), commits all of them, returns the hash. */
  commit(files: Record<string, string | null>, ...gitArgs: string[]): string;
  write(files: Record<string, string | null>): void;
  history(id: string): Promise<PageHistoryResult>;
}

export async function historyFixture(
  extraGitConfig = "",
): Promise<HistoryFixture> {
  const fx = createTestRepo({ initialCommit: true, extraGitConfig });
  const repo = must(await openRepo(fx.repoDir, { gitEnv: fx.gitEnv }));
  const write = (files: Record<string, string | null>): void => {
    for (const [path, text] of Object.entries(files)) {
      const fullPath = join(fx.repoDir, path);
      if (text === null) {
        rmSync(fullPath);
      } else {
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, text);
      }
    }
  };
  return {
    ...fx,
    repo,
    write,
    commit(files, ...gitArgs) {
      write(files);
      fx.git(["add", "-A"]);
      fx.git([...gitArgs, "commit", "-q", "-m", "by hand"]);
      return fx.git(["rev-parse", "HEAD"]).trim();
    },
    history: async (id) => must(await repo.pageHistory(id)),
  };
}

export function outline(
  versions: readonly PageVersion[],
): (string | undefined)[][] {
  return versions.map((version) =>
    version.kind === "moved"
      ? [version.kind, version.path, version.fromPath]
      : [version.kind, version.path],
  );
}
