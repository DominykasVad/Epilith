import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createTestRepo,
  type TestRepoFixture,
} from "../engine/repo/helpers.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUN_TIMEOUT_MS = 60_000;

let other: TestRepoFixture;

beforeEach(() => {
  other = createTestRepo({ initialCommit: true });
});

afterEach(() => {
  other.cleanup();
});

/** Every file with its content: settings, refs, objects, index and the rest. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files[path] = readFileSync(path, "latin1");
    }
  }
  return files;
}

it(
  "keeps tests away from the repo that GIT_DIR points to",
  () => {
    const gitDir = join(other.repoDir, ".git");
    const before = snapshot(other.repoDir);

    const run = spawnSync(
      process.execPath,
      [
        join(ROOT, "node_modules/vitest/vitest.mjs"),
        "run",
        "--config",
        "test/setup/inherited-env.config.ts",
      ],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          GIT_DIR: gitDir,
          GIT_WORK_TREE: other.repoDir,
          GIT_INDEX_FILE: join(gitDir, "index"),
        },
        encoding: "utf8",
        timeout: RUN_TIMEOUT_MS,
      },
    );

    expect(snapshot(other.repoDir)).toEqual(before);
    // Also fails when the small file wasn't found or didn't run.
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  },
  // Longer than the process may take, so that its output is reported.
  RUN_TIMEOUT_MS + 5_000,
);
