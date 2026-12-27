import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FILE_BYTES, pageVersion } from "../../../src/engine/page/index.js";
import type { RepoContext } from "../../../src/engine/repo/git-commit.js";
import {
  type RestorePageTextInput,
  restorePageText,
} from "../../../src/engine/repo/restore.js";
import {
  createTestRepo,
  samplePageText,
  type TestRepoFixture,
} from "./helpers.js";

const WAIT_SIGN_SCRIPT = resolve("test/engine/repo/scripts/wait-sign.mjs");

const ID = "P123456";
const OTHER_ID = "P777777";
const PAGE = "docs/note/page.md";
const OTHER = "docs/note/other.md";
const FROM = "0123456789abcdef0123456789abcdef01234567";
const AGENT = { kind: "named", name: "claude/planner" } as const;

const AGENT_COMMIT =
  "claude/planner <claude-planner@epilith.invalid> | Repo Owner <owner@example.com>";
const OWNER_COMMIT =
  "Repo Owner <owner@example.com> | Repo Owner <owner@example.com>";

// Unknown header fields, a comment and odd spacing: all of it has to come back.
const OLD = `---\nid: ${ID}\ntype: design\ntitle:   "Old Title"\ncreated: 2026-12-25\n# kept\nmood: [calm,  odd]\n---\nold body, no final newline`;
const NOW = samplePageText({ id: ID, title: "New Title", body: "new\n" });
const OTHER_TEXT = samplePageText({ id: OTHER_ID, title: "Other" });

const fixtures: TestRepoFixture[] = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

function write(fx: TestRepoFixture, path: string, text: string): void {
  const full = join(fx.repoDir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

function read(fx: TestRepoFixture, path: string): string {
  return readFileSync(join(fx.repoDir, path), "utf8");
}

function exists(fx: TestRepoFixture, path: string): boolean {
  return existsSync(join(fx.repoDir, path));
}

function remove(fx: TestRepoFixture, path: string): void {
  rmSync(join(fx.repoDir, path));
}

function status(fx: TestRepoFixture): string {
  return fx.git(["status", "--porcelain=v1", "-uall"]);
}

/** Everything a failed restore must leave as it was. */
function snapshot(fx: TestRepoFixture) {
  return {
    head: fx.git(["rev-parse", "HEAD"]),
    index: fx.git(["ls-files", "-s"]),
    status: status(fx),
  };
}

function commitsSince(fx: TestRepoFixture, base: string): string[] {
  return fx
    .git([
      "log",
      "--reverse",
      "--format=%an <%ae> | %cn <%ce> | %B%x00",
      `${base.trim()}..HEAD`,
    ])
    .split("\0")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** A repo in which the page and one other page are committed. */
function setup(env: Record<string, string> = {}) {
  const fx = createTestRepo({ initialCommit: true });
  fixtures.push(fx);
  write(fx, PAGE, NOW);
  write(fx, OTHER, OTHER_TEXT);
  fx.git(["add", "--", "docs"]);
  fx.git(["commit", "-m", "seed"]);

  const root = realpathSync(fx.repoDir);
  const ctx: RepoContext = {
    root,
    gitDir: join(root, ".git"),
    gitCommonDir: join(root, ".git"),
    commitTimeoutMs: 10_000,
    lockTimeoutMs: 5_000,
    indexLockTimeoutMs: 2_000,
    gitEnv: { ...fx.gitEnv, ...env },
  };
  const restore = (input: Partial<RestorePageTextInput> = {}) =>
    restorePageText(ctx, {
      id: ID,
      bytes: Buffer.from(OLD, "utf8"),
      restoredFrom: FROM,
      baseVersion: null,
      writer: AGENT,
      ...input,
    });
  return { fx, restore };
}

const nowVersion = pageVersion(Buffer.from(NOW, "utf8"));

function commitDeletion(fx: TestRepoFixture): void {
  fx.git(["rm", "--quiet", "--", PAGE]);
  fx.git(["commit", "-m", "delete page"]);
}

function useSigner(fx: TestRepoFixture, script: string): void {
  const signer = join(fx.baseDir, "signer.sh");
  writeFileSync(signer, `#!/bin/sh\n${script}\n`);
  chmodSync(signer, 0o755);
  fx.git(["config", "commit.gpgsign", "true"]);
  fx.git(["config", "gpg.program", signer]);
}

const failSigning = (fx: TestRepoFixture) =>
  useSigner(fx, "echo 'gpg: signing failed: no secret key' >&2\nexit 1");

const pauseSigning = (fx: TestRepoFixture) =>
  useSigner(
    fx,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(WAIT_SIGN_SCRIPT)} "$@"`,
  );

function waitForSigner(readyFile: string): Promise<number> {
  return new Promise((done) => {
    const check = () => {
      if (existsSync(readyFile)) {
        watcher.close();
        done(Number(readFileSync(readyFile, "utf8").trim()));
      }
    };
    const watcher = watch(dirname(readyFile), check);
    check();
  });
}

const RESTORE_MESSAGE = `restore design ${ID}: Old Title\n\nRestored-From: ${FROM}`;

describe("restoring an existing page", () => {
  it("writes exactly the given text in one commit and keeps the file mode", async () => {
    const { fx, restore } = setup();
    const full = join(fx.repoDir, PAGE);
    chmodSync(full, 0o755);
    fx.git(["commit", "-am", "executable"]);
    const base = fx.git(["rev-parse", "HEAD"]);

    const res = await restore({ baseVersion: nowVersion });

    expect(res).toMatchObject({
      ok: true,
      value: {
        changed: true,
        path: PAGE,
        commit: fx.git(["rev-parse", "HEAD"]).trim(),
        page: { id: ID, type: "design", title: "Old Title" },
      },
    });
    expect(read(fx, PAGE)).toBe(OLD);
    expect(fx.git(["cat-file", "-p", `HEAD:${PAGE}`])).toBe(OLD);
    expect(statSync(full).mode & 0o777).toBe(0o755);
    expect(commitsSince(fx, base)).toEqual([
      `${AGENT_COMMIT} | ${RESTORE_MESSAGE}`,
    ]);
    expect(status(fx)).toBe("");
  });

  it("makes no commit when the text is already the same", async () => {
    const { fx, restore } = setup();
    const before = snapshot(fx);
    const res = await restore({
      bytes: Buffer.from(NOW, "utf8"),
      baseVersion: nowVersion,
    });
    expect(res).toMatchObject({
      ok: true,
      value: { changed: false, path: PAGE, commit: null },
    });
    expect(snapshot(fx)).toEqual(before);
  });

  it("commits the user's uncommitted edit first", async () => {
    const { fx, restore } = setup();
    const base = fx.git(["rev-parse", "HEAD"]);
    const edited = `${NOW}by hand\n`;
    write(fx, PAGE, edited);

    const res = await restore({
      baseVersion: pageVersion(Buffer.from(edited, "utf8")),
    });

    expect(res.ok).toBe(true);
    expect(commitsSince(fx, base)).toEqual([
      `${OWNER_COMMIT} | change note ${ID} outside Epilith: New Title`,
      `${AGENT_COMMIT} | ${RESTORE_MESSAGE}`,
    ]);
    expect(fx.git(["cat-file", "-p", `HEAD~1:${PAGE}`])).toBe(edited);
    expect(read(fx, PAGE)).toBe(OLD);
  });

  it("refuses an outdated or missing version with the current text, and a path", async () => {
    const { fx, restore } = setup();
    const before = snapshot(fx);
    const conflict = {
      ok: false,
      error: {
        code: "CONFLICT",
        currentText: NOW,
        currentVersion: nowVersion,
        currentPath: PAGE,
      },
    };
    expect(await restore({ baseVersion: "outdated" })).toMatchObject(conflict);
    expect(await restore({ baseVersion: null })).toMatchObject(conflict);
    expect(await restore({ baseVersion: null, path: PAGE })).toMatchObject(
      conflict,
    );
    expect(
      await restore({ baseVersion: nowVersion, path: "docs/note/new.md" }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    expect(snapshot(fx)).toEqual(before);
  });

  it("keeps an edit made while the outside commit waits for its signature", async () => {
    const readyDir = createTestRepo();
    fixtures.push(readyDir);
    const readyFile = join(readyDir.baseDir, "ready");
    const { fx, restore } = setup({ EPILITH_SIGN_READY_FILE: readyFile });
    pauseSigning(fx);
    const first = `${NOW}first\n`;
    const second = `${NOW}second\n`;
    write(fx, PAGE, first);

    const pending = restore({
      baseVersion: pageVersion(Buffer.from(first, "utf8")),
    });
    const signer = await waitForSigner(readyFile);
    write(fx, PAGE, second);
    process.kill(signer, "SIGUSR1");

    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", currentText: second },
    });
    expect(read(fx, PAGE)).toBe(second);
    expect(fx.git(["cat-file", "-p", `HEAD:${PAGE}`])).toBe(first);
  });
});

describe("restoring a deleted page", () => {
  it.each([
    ["the same path", PAGE],
    ["another path", "docs/note/elsewhere.md"],
    ["a missing folder", "docs/new/deep/page.md"],
  ])("restores it at %s", async (_name, path) => {
    const { fx, restore } = setup();
    commitDeletion(fx);
    const base = fx.git(["rev-parse", "HEAD"]);

    const res = await restore({ path });

    expect(res).toMatchObject({
      ok: true,
      value: {
        changed: true,
        path,
        commit: fx.git(["rev-parse", "HEAD"]).trim(),
      },
    });
    expect(read(fx, path)).toBe(OLD);
    expect(commitsSince(fx, base)).toEqual([
      `${AGENT_COMMIT} | ${RESTORE_MESSAGE}`,
    ]);
    expect(status(fx)).toBe("");
  });

  it("refuses a path that is taken, also in other letter case, and a missing path", async () => {
    const { fx, restore } = setup();
    commitDeletion(fx);
    const before = snapshot(fx);
    for (const path of [OTHER, "docs/note/Other.md", "docs/Note/page.md"]) {
      expect(await restore({ path })).toMatchObject({
        ok: false,
        error: { code: "PATH_EXISTS" },
      });
    }
    expect(await restore()).toMatchObject({
      ok: false,
      error: { code: "INVALID_INPUT" },
    });
    expect(snapshot(fx)).toEqual(before);
    expect(read(fx, OTHER)).toBe(OTHER_TEXT);
  });

  it("refuses a version for a page that doesn't exist", async () => {
    const { fx, restore } = setup();
    commitDeletion(fx);
    expect(
      await restore({ baseVersion: nowVersion, path: PAGE }),
    ).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", currentText: null, currentVersion: null },
    });
    expect(exists(fx, PAGE)).toBe(false);
  });
});

describe("restoring a page deleted by hand without a commit", () => {
  const deletions: [string, (fx: TestRepoFixture) => void][] = [
    ["rm", (fx) => remove(fx, PAGE)],
    ["git rm", (fx) => fx.git(["rm", "--quiet", "--", PAGE])],
  ];
  const DELETE_COMMIT = `${OWNER_COMMIT} | delete note ${ID} outside Epilith: New Title`;

  it.each(deletions)(
    "commits the deletion (%s) as the user first and leaves other deletions alone",
    async (_name, deletePage) => {
      const { fx, restore } = setup();
      const base = fx.git(["rev-parse", "HEAD"]);
      deletePage(fx);
      remove(fx, OTHER);

      const res = await restore({ path: PAGE });

      expect(res.ok).toBe(true);
      expect(commitsSince(fx, base)).toEqual([
        DELETE_COMMIT,
        `${AGENT_COMMIT} | ${RESTORE_MESSAGE}`,
      ]);
      expect(
        fx.git(["show", "--format=", "--name-status", "HEAD~1"]).trim(),
      ).toBe(`D\t${PAGE}`);
      expect(read(fx, PAGE)).toBe(OLD);
      expect(status(fx)).toBe(` D ${OTHER}\n`);
    },
  );

  it.each(deletions)(
    "restores exactly the text HEAD had before the deletion (%s)",
    async (_name, deletePage) => {
      const { fx, restore } = setup();
      const base = fx.git(["rev-parse", "HEAD"]);
      deletePage(fx);

      const res = await restore({ path: PAGE, bytes: Buffer.from(NOW) });

      expect(res).toMatchObject({ ok: true, value: { changed: true } });
      expect(commitsSince(fx, base)).toHaveLength(2);
      expect(read(fx, PAGE)).toBe(NOW);
      expect(status(fx)).toBe("");
    },
  );

  it.each(deletions)(
    "keeps the deletion (%s) and the index when its commit fails",
    async (_name, deletePage) => {
      const { fx, restore } = setup();
      deletePage(fx);
      write(fx, "staged.txt", "staged\n");
      fx.git(["add", "--", "staged.txt"]);
      failSigning(fx);
      const before = snapshot(fx);

      expect(await restore({ path: "docs/new/page.md" })).toMatchObject({
        ok: false,
        error: { code: "COMMIT_FAILED" },
      });
      expect(snapshot(fx)).toEqual(before);
      expect(exists(fx, PAGE)).toBe(false);
      expect(exists(fx, "docs/new")).toBe(false);
    },
  );

  it("leaves a clean deleted state when only the restore commit fails", async () => {
    const { fx, restore } = setup();
    const base = fx.git(["rev-parse", "HEAD"]);
    remove(fx, PAGE);
    const hook = join(fx.repoDir, ".git/hooks/commit-msg");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\n! grep -q "^restore" "$1"\n');
    chmodSync(hook, 0o755);

    expect(await restore({ path: PAGE })).toMatchObject({
      ok: false,
      error: { code: "COMMIT_FAILED" },
    });
    expect(commitsSince(fx, base)).toEqual([DELETE_COMMIT]);
    expect(exists(fx, PAGE)).toBe(false);
    expect(status(fx)).toBe("");
  });

  it("refuses the path of another page whose deletion isn't committed", async () => {
    const { fx, restore } = setup();
    remove(fx, PAGE);
    remove(fx, OTHER);
    const before = snapshot(fx);
    for (const path of [OTHER, "docs/note/Other.md"]) {
      expect(await restore({ path })).toMatchObject({
        ok: false,
        error: { code: "PATH_EXISTS", paths: [path, OTHER] },
      });
    }
    expect(snapshot(fx)).toEqual(before);
  });

  it("keeps a page the user brings back while the deletion waits for its signature", async () => {
    const readyDir = createTestRepo();
    fixtures.push(readyDir);
    const readyFile = join(readyDir.baseDir, "ready");
    const { fx, restore } = setup({ EPILITH_SIGN_READY_FILE: readyFile });
    pauseSigning(fx);
    remove(fx, PAGE);

    const pending = restore({ path: "docs/note/elsewhere.md" });
    const signer = await waitForSigner(readyFile);
    write(fx, PAGE, `${NOW}back\n`);
    process.kill(signer, "SIGUSR1");

    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", currentText: `${NOW}back\n` },
    });
    expect(read(fx, PAGE)).toBe(`${NOW}back\n`);
    expect(exists(fx, "docs/note/elsewhere.md")).toBe(false);
  });
});

describe("a restore whose signature fails", () => {
  it.each([
    ["an existing page", false],
    ["a deleted page", true],
  ])("leaves disk and index as before for %s", async (_name, isDeleted) => {
    const { fx, restore } = setup();
    if (isDeleted) {
      commitDeletion(fx);
    }
    write(fx, "staged.txt", "staged\n");
    fx.git(["add", "--", "staged.txt"]);
    write(fx, "staged.txt", "newer\n");
    failSigning(fx);
    const before = snapshot(fx);

    const res = await restore(
      isDeleted ? { path: "docs/new/page.md" } : { baseVersion: nowVersion },
    );

    expect(res).toMatchObject({ ok: false, error: { code: "COMMIT_FAILED" } });
    expect(snapshot(fx)).toEqual(before);
    expect(exists(fx, "docs/new")).toBe(false);
    if (!isDeleted) {
      expect(read(fx, PAGE)).toBe(NOW);
    }
  });
});

describe("input a restore refuses", () => {
  it.each<[string, Partial<RestorePageTextInput>, string]>([
    [
      "text with another ID",
      { bytes: Buffer.from(OTHER_TEXT) },
      "INVALID_INPUT",
    ],
    ["unreadable text", { bytes: Buffer.from("no header\n") }, "PAGE_ERROR"],
    ["invalid UTF-8", { bytes: Buffer.from([0xff, 0xfe]) }, "PAGE_ERROR"],
    [
      "too large text",
      { bytes: Buffer.alloc(MAX_FILE_BYTES + 1, "a") },
      "FILE_TOO_LARGE",
    ],
    ["a short hash", { restoredFrom: "0123456" }, "INVALID_INPUT"],
    ["a ref name", { restoredFrom: "HEAD" }, "INVALID_INPUT"],
    ["a hash with a newline", { restoredFrom: `${FROM}\n` }, "INVALID_INPUT"],
    ["a missing writer", { writer: undefined as never }, "INVALID_WRITER"],
    ["an empty version", { baseVersion: "" }, "INVALID_INPUT"],
    ["a path outside docs", { path: "../x.md" }, "INVALID_PATH"],
    ["a symlinked folder", { path: "docs/linked/x.md" }, "SYMLINK_NOT_ALLOWED"],
  ])("%s", async (_name, input, code) => {
    const { fx, restore } = setup();
    const outside = join(fx.baseDir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(fx.repoDir, "docs/linked"));
    // Deleted by hand: a refusal must come before that deletion is committed.
    remove(fx, PAGE);
    const before = snapshot(fx);

    expect(await restore({ path: PAGE, ...input })).toMatchObject({
      ok: false,
      error: { code },
    });
    expect(snapshot(fx)).toEqual(before);
    expect(exists(fx, PAGE)).toBe(false);
    expect(existsSync(join(outside, "x.md"))).toBe(false);
  });

  it("two files with the ID", async () => {
    const { fx, restore } = setup();
    write(fx, "docs/note/copy.md", NOW);
    const before = snapshot(fx);
    for (const baseVersion of [null, nowVersion]) {
      expect(await restore({ baseVersion })).toMatchObject({
        ok: false,
        error: { code: "DUPLICATE_ID", paths: ["docs/note/copy.md", PAGE] },
      });
    }
    expect(snapshot(fx)).toEqual(before);
  });

  it("accepts a 64-character hash", async () => {
    const { restore } = setup();
    const res = await restore({
      restoredFrom: "a".repeat(64),
      baseVersion: nowVersion,
    });
    expect(res.ok).toBe(true);
  });
});
