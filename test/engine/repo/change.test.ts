import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openRepo,
  validateWriter,
  type Writer,
} from "../../../src/engine/repo/index.js";
import {
  createTestRepo,
  samplePageText,
  type TestRepoFixture,
} from "./helpers.js";

const fixtures: TestRepoFixture[] = [];

function trackFixture(fixture: TestRepoFixture): TestRepoFixture {
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

describe("writer validation", () => {
  it("accepts valid named and user writers and refuses missing or malformed writers", () => {
    expect(validateWriter({ kind: "user" }).ok).toBe(true);
    expect(validateWriter({ kind: "named", name: "claude/planner" }).ok).toBe(
      true,
    );
    expect(
      validateWriter({ kind: "named", name: "agent-1.0/sub_2/run" }).ok,
    ).toBe(true);
    expect(validateWriter({ kind: "named", name: "a".repeat(64) }).ok).toBe(
      true,
    );

    const invalid: unknown[] = [
      undefined,
      null,
      {},
      { kind: "other" },
      { kind: "named" },
      { kind: "named", name: "" },
      { kind: "named", name: "a".repeat(65) },
      { kind: "named", name: "Claude/planner" },
      { kind: "named", name: "-bad" },
      { kind: "named", name: ".bad" },
      { kind: "named", name: "a//b" },
      { kind: "named", name: "a/" },
      { kind: "named", name: "/a" },
      { kind: "named", name: "a/.b" },
      { kind: "named", name: "has space" },
    ];
    for (const w of invalid) {
      const res = validateWriter(w);
      expect(res.ok, `expected ${JSON.stringify(w)} to fail`).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_WRITER");
      }
    }
  });
});

describe("changePage", () => {
  it("commits title, tickets, body, and sequential passages as one commit with correct author and committer", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Dominykas",
        userEmail: "dom@example.com",
      }),
    );
    mkdirSync(join(fx.repoDir, "docs", "note"), { recursive: true });
    const pageRel = "docs/note/alpha.md";
    writeFileSync(
      join(fx.repoDir, pageRel),
      samplePageText({
        id: "P111111",
        title: "Alpha",
        body: "Line one.\nLine two.\n",
      }),
    );
    fx.git(["add", "--", pageRel]);
    fx.git(["commit", "-m", "seed alpha"]);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const read1 = await repo.readPage("P111111");
    expect(read1.ok).toBe(true);
    if (!read1.ok) return;

    // Combined change: title + tickets + passages applied in order (one commit, named author).
    const changed = await repo.changePage(
      "P111111",
      read1.value.version,
      {
        title: "Alpha Revised",
        tickets: ["T000001", "T000002"],
        passages: [
          { old: "Line one.", new: "First line." },
          { old: "First line.\nLine two.", new: "First line!\nSecond line!" },
        ],
      },
      { kind: "named", name: "claude/planner" },
    );

    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.value.changed).toBe(true);
    if (!changed.value.changed) return;

    expect(changed.value.page.title).toBe("Alpha Revised");
    expect(changed.value.page.tickets).toEqual(["T000001", "T000002"]);
    expect(changed.value.page.body).toBe("First line!\nSecond line!\n");
    expect(changed.value.path).toBe(pageRel);

    const meta = fx
      .git(["show", "-s", "--format=%H%n%an <%ae>%n%cn <%ce>%n%s", "HEAD"])
      .trim()
      .split("\n");
    expect(meta).toEqual([
      changed.value.commit,
      "claude/planner <claude-planner@epilith.invalid>",
      "Dominykas <dom@example.com>",
      "change note P111111: Alpha Revised",
    ]);

    const filesInCommit = fx
      .git(["show", "--name-only", "--format=", "HEAD"])
      .trim()
      .split("\n");
    expect(filesInCommit).toEqual([pageRel]);

    // Remove tickets and replace body as user writer.
    const changed2 = await repo.changePage(
      "P111111",
      changed.value.page.version,
      { tickets: null, body: "Brand new body.\n" },
      { kind: "user" },
    );
    expect(changed2.ok).toBe(true);
    if (!changed2.ok || !changed2.value.changed) return;
    expect(changed2.value.page.tickets).toBeUndefined();
    expect(changed2.value.page.body).toBe("Brand new body.\n");

    const meta2 = fx
      .git(["show", "-s", "--format=%an <%ae>%n%cn <%ce>", "HEAD"])
      .trim()
      .split("\n");
    expect(meta2).toEqual([
      "Dominykas <dom@example.com>",
      "Dominykas <dom@example.com>",
    ]);

    // No-op change creates no commit and reports changed: false.
    const headBeforeNoop = fx.git(["rev-parse", "HEAD"]).trim();
    const noop = await repo.changePage(
      "P111111",
      changed2.value.page.version,
      { title: "Alpha Revised" },
      { kind: "named", name: "claude/planner" },
    );
    expect(noop.ok).toBe(true);
    if (noop.ok) {
      expect(noop.value.changed).toBe(false);
      expect(noop.value.commit).toBeNull();
    }
    expect(fx.git(["rev-parse", "HEAD"]).trim()).toBe(headBeforeNoop);
  });

  it("refuses missing writer and body+passages together before touching anything", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const pageRel = "docs/p.md";
    writeFileSync(join(fx.repoDir, pageRel), samplePageText({ id: "P222222" }));
    fx.git(["add", "--", pageRel]);
    fx.git(["commit", "-m", "seed"]);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const read = await opened.value.readPage("P222222");
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    const noWriter = await opened.value.changePage(
      "P222222",
      read.value.version,
      { title: "New" },
      undefined as unknown as Writer,
    );
    expect(noWriter.ok).toBe(false);
    if (!noWriter.ok) {
      expect(noWriter.error.code).toBe("INVALID_WRITER");
    }

    const both = await opened.value.changePage(
      "P222222",
      read.value.version,
      { body: "x\n", passages: [{ old: "Hello", new: "Hi" }] },
      { kind: "user" },
    );
    expect(both.ok).toBe(false);
    if (!both.ok) {
      expect(both.error.code).toBe("INVALID_INPUT");
    }
  });

  it("returns CONFLICT with current text and version when changed or deleted since reading", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const pageRel = "docs/p.md";
    writeFileSync(
      join(fx.repoDir, pageRel),
      samplePageText({ id: "P333333", title: "V1", body: "v1\n" }),
    );
    fx.git(["add", "--", pageRel]);
    fx.git(["commit", "-m", "seed"]);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const readV1 = await repo.readPage("P333333");
    expect(readV1.ok).toBe(true);
    if (!readV1.ok) return;

    // Modify the page to V2.
    const saveV2 = await repo.changePage(
      "P333333",
      readV1.value.version,
      { title: "V2" },
      { kind: "user" },
    );
    expect(saveV2.ok && saveV2.value.changed).toBe(true);
    if (!saveV2.ok || !saveV2.value.changed) return;

    // Saving against V1 must fail with CONFLICT carrying V2 text and version.
    const stale = await repo.changePage(
      "P333333",
      readV1.value.version,
      { title: "Stale" },
      { kind: "user" },
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe("CONFLICT");
      expect(stale.error.currentVersion).toBe(saveV2.value.page.version);
      expect(stale.error.currentText).toContain("title: V2");
    }

    // Delete file outside Epilith, then attempt change against V2 -> CONFLICT with null current state.
    unlinkSync(join(fx.repoDir, pageRel));
    const afterDelete = await repo.changePage(
      "P333333",
      saveV2.value.page.version,
      { title: "After Delete" },
      { kind: "user" },
    );
    expect(afterDelete.ok).toBe(false);
    if (!afterDelete.ok) {
      expect(afterDelete.error.code).toBe("CONFLICT");
      expect(afterDelete.error.currentText).toBeNull();
      expect(afterDelete.error.currentVersion).toBeNull();
    }
  });

  it("commits uncommitted user edits separately before saving as a named writer", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: true,
        userName: "Alice",
        userEmail: "alice@example.com",
      }),
    );
    const pageRel = "docs/manual.md";
    writeFileSync(
      join(fx.repoDir, pageRel),
      samplePageText({ id: "P444444", title: "Manual", body: "Initial.\n" }),
    );
    fx.git(["add", "--", pageRel]);
    fx.git(["commit", "-m", "seed manual"]);

    // User edits the file outside Epilith without committing.
    const editedByUser = samplePageText({
      id: "P444444",
      title: "Manual",
      body: "Initial.\nEdited by Alice.\n",
    });
    writeFileSync(join(fx.repoDir, pageRel), editedByUser);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const read = await opened.value.readPage("P444444");
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    const saved = await opened.value.changePage(
      "P444444",
      read.value.version,
      { body: "Initial.\nEdited by Alice.\nRefined by agent.\n" },
      { kind: "named", name: "claude/planner" },
    );
    expect(saved.ok && saved.value.changed).toBe(true);

    // Expect two new commits: user's outside edit first, then agent's change.
    const log = fx
      .git(["log", "-n", "2", "--format=%an <%ae> | %s"])
      .trim()
      .split("\n");
    expect(log).toEqual([
      "claude/planner <claude-planner@epilith.invalid> | change note P444444: Manual",
      "Alice <alice@example.com> | change note P444444 outside Epilith: Manual",
    ]);

    // Verify Alice's exact text is preserved in HEAD~1.
    const aliceBlob = fx.git(["cat-file", "-p", `HEAD~1:${pageRel}`]);
    expect(aliceBlob).toBe(editedByUser);
  });

  it("includes the removal of a manually renamed page in the outside commit across change, move, and delete without touching other manual deletions", async () => {
    for (const op of ["change", "move", "delete"] as const) {
      const fx = trackFixture(
        createTestRepo({
          initialCommit: true,
          userName: "Alice",
          userEmail: "alice@example.com",
        }),
      );
      mkdirSync(join(fx.repoDir, "docs", "note"), { recursive: true });
      const oldRel = "docs/note/old-name.md";
      const renamedRel = "docs/note/new-name.md";
      const otherDeletedRel = "docs/note/other-deleted.md";

      writeFileSync(
        join(fx.repoDir, oldRel),
        samplePageText({
          id: "P888888",
          title: "Renamed Page",
          body: "Body.\n",
        }),
      );
      writeFileSync(
        join(fx.repoDir, otherDeletedRel),
        samplePageText({
          id: "P999999",
          title: "Other Deleted",
          body: "Gone.\n",
        }),
      );
      fx.git(["add", "--", oldRel, otherDeletedRel]);
      fx.git(["commit", "-m", "seed pages"]);

      // User renames P888888 by hand and deletes P999999 by hand.
      renameSync(join(fx.repoDir, oldRel), join(fx.repoDir, renamedRel));
      unlinkSync(join(fx.repoDir, otherDeletedRel));

      const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      const repo = opened.value;

      const read = await repo.readPage("P888888");
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.value.path).toBe(renamedRel);

      if (op === "change") {
        const res = await repo.changePage(
          "P888888",
          read.value.version,
          { body: "Body updated.\n" },
          { kind: "named", name: "claude/planner" },
        );
        expect(res.ok && res.value.changed).toBe(true);
      } else if (op === "move") {
        const res = await repo.movePage(
          "P888888",
          read.value.version,
          "docs/note/final-name.md",
          { kind: "named", name: "claude/planner" },
        );
        expect(res.ok).toBe(true);
      } else {
        const res = await repo.deletePage("P888888", read.value.version, {
          kind: "named",
          name: "claude/planner",
        });
        expect(res.ok).toBe(true);
      }

      // HEAD must never contain the old path (no duplicate ID in HEAD).
      const trackedUnderDocs = fx
        .git(["ls-tree", "-r", "--name-only", "HEAD", "--", "docs"])
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(trackedUnderDocs).not.toContain(oldRel);
      if (op === "change") {
        expect(trackedUnderDocs).toContain(renamedRel);
      } else if (op === "move") {
        expect(trackedUnderDocs).not.toContain(renamedRel);
        expect(trackedUnderDocs).toContain("docs/note/final-name.md");
      } else {
        expect(trackedUnderDocs).not.toContain(renamedRel);
      }

      // The outside commit (HEAD~1) must have removed oldRel and added renamedRel as the user.
      const outsideAuthor = fx
        .git(["show", "-s", "--format=%an <%ae> | %s", "HEAD~1"])
        .trim();
      expect(outsideAuthor).toBe(
        "Alice <alice@example.com> | change note P888888 outside Epilith: Renamed Page",
      );
      const outsideFiles = fx
        .git(["show", "--name-status", "--format=", "HEAD~1"])
        .trim();
      expect(outsideFiles).toContain(oldRel);
      expect(outsideFiles).toContain(renamedRel);

      // The other page deleted by hand must stay an uncommitted deletion.
      expect(fx.git(["status", "--porcelain=v1"])).toBe(
        ` D ${otherDeletedRel}\n`,
      );
    }
  });

  it("preserves unrelated staged/dirty files, preserves file permissions, and cleans leftover temp files", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    mkdirSync(join(fx.repoDir, "docs", "note"), { recursive: true });
    const pageRel = "docs/note/perm.md";
    const pageFull = join(fx.repoDir, pageRel);
    writeFileSync(pageFull, samplePageText({ id: "P555555", title: "Perm" }));
    chmodSync(pageFull, 0o750);

    writeFileSync(join(fx.repoDir, "docs", "other.md"), "v1\n");
    fx.git(["add", "--", pageRel, "docs/other.md"]);
    fx.git(["commit", "-m", "seed"]);

    // Stage one edit and leave another unstaged edit on unrelated files.
    writeFileSync(join(fx.repoDir, "docs", "other.md"), "v2-staged\n");
    fx.git(["add", "--", "docs/other.md"]);
    writeFileSync(join(fx.repoDir, "docs", "other.md"), "v3-worktree\n");
    writeFileSync(join(fx.repoDir, "scratch-untracked.txt"), "keep me\n");

    // Leftover crash temp file in same folder.
    const staleTmp = join(fx.repoDir, "docs", "note", ".epilith-oldcrash.tmp");
    writeFileSync(staleTmp, "leftover");

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const read = await opened.value.readPage("P555555");
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    const saved = await opened.value.changePage(
      "P555555",
      read.value.version,
      { title: "Perm Updated" },
      { kind: "user" },
    );
    expect(saved.ok && saved.value.changed).toBe(true);

    // Permissions preserved.
    expect(statSync(pageFull).mode & 0o777).toBe(0o750);
    // Stale temp file cleaned up.
    expect(existsSync(staleTmp)).toBe(false);
    // Unrelated staged + unstaged + untracked files untouched.
    expect(fx.git(["status", "--porcelain=v1"])).toBe(
      "MM docs/other.md\n?? scratch-untracked.txt\n",
    );
    expect(fx.git(["show", ":docs/other.md"])).toBe("v2-staged\n");
    expect(readFileSync(join(fx.repoDir, "docs", "other.md"), "utf8")).toBe(
      "v3-worktree\n",
    );
  });

  it("refuses saves during merge, rebase, cherry-pick, revert, and detached HEAD", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const pageRel = "docs/state.md";
    writeFileSync(
      join(fx.repoDir, pageRel),
      samplePageText({ id: "P666666", title: "State" }),
    );
    fx.git(["add", "--", pageRel]);
    fx.git(["commit", "-m", "seed"]);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const read = await opened.value.readPage("P666666");
    expect(read.ok).toBe(true);
    if (!read.ok) return;

    // Simulate merge in progress using a real git merge conflict.
    fx.git(["checkout", "-b", "branch-b"]);
    writeFileSync(join(fx.repoDir, "README.md"), "from b\n");
    fx.git(["add", "--", "README.md"]);
    fx.git(["commit", "-m", "b"]);
    fx.git(["checkout", "main"]);
    writeFileSync(join(fx.repoDir, "README.md"), "from main\n");
    fx.git(["add", "--", "README.md"]);
    fx.git(["commit", "-m", "main"]);
    try {
      fx.git(["merge", "branch-b"]);
    } catch {
      // Expected merge conflict leaves MERGE_HEAD in place.
    }

    const duringMerge = await opened.value.changePage(
      "P666666",
      read.value.version,
      { title: "Blocked" },
      { kind: "user" },
    );
    expect(duringMerge.ok).toBe(false);
    if (!duringMerge.ok) {
      expect(duringMerge.error.code).toBe("REPO_IN_MERGE");
    }
    fx.git(["merge", "--abort"]);

    // Rebase, cherry-pick, revert markers
    const markers: Array<[string, string]> = [
      ["rebase-merge", "REPO_IN_REBASE"],
      ["CHERRY_PICK_HEAD", "REPO_IN_CHERRY_PICK"],
      ["REVERT_HEAD", "REPO_IN_REVERT"],
    ];
    for (const [marker, expectedCode] of markers) {
      const markerPath = join(fx.repoDir, ".git", marker);
      writeFileSync(markerPath, "deadbeef\n");
      const res = await opened.value.changePage(
        "P666666",
        read.value.version,
        { title: "Blocked" },
        { kind: "user" },
      );
      unlinkSync(markerPath);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(expectedCode);
      }
    }

    // Detached HEAD
    fx.git(["checkout", "--detach", "HEAD"]);
    const detached = await opened.value.changePage(
      "P666666",
      read.value.version,
      { title: "Blocked" },
      { kind: "user" },
    );
    expect(detached.ok).toBe(false);
    if (!detached.ok) {
      expect(detached.error.code).toBe("DETACHED_HEAD");
    }
  });
});
