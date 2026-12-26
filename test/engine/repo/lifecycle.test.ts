import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openRepo,
  SLUG_MAX_LENGTH,
  slugifyTitle,
} from "../../../src/engine/repo/index.js";
import { createTestRepo, type TestRepoFixture } from "./helpers.js";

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

describe("slugifyTitle", () => {
  it("strips Lithuanian diacritics, lower-cases, caps at 60 chars, and falls back to lower-case ID", () => {
    expect(slugifyTitle("Žinių bazė", "P865DEV")).toBe("ziniu-baze");
    expect(slugifyTitle("Ąčęėįšųūž ĄČĘĖĮŠŲŪŽ", "P865DEV")).toBe(
      "aceeisuuz-aceeisuuz",
    );
    expect(slugifyTitle("🎉🔥🚀", "P865DEV")).toBe("p865dev");
    expect(slugifyTitle("---", "P865DEV")).toBe("p865dev");

    const veryLong = `${"word-".repeat(20)}end`;
    const slug = slugifyTitle(veryLong, "P865DEV");
    expect(slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(slug.endsWith("-")).toBe(false);
  });
});

describe("createPage, movePage, and deletePage", () => {
  it("creates standard and diary pages, resolves case-insensitive slug clashes, and never overwrites", async () => {
    const fx = trackFixture(
      createTestRepo({
        initialCommit: false,
        userName: "Owner",
        userEmail: "owner@example.com",
      }),
    );

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    // Works on a repo with zero commits!
    const created1 = await repo.createPage(
      {
        type: "note",
        title: "Žinių bazė",
        created: "2026-12-25",
        tickets: ["T000001"],
        body: "First note.\n",
      },
      { kind: "named", name: "claude/planner" },
    );
    expect(created1.ok).toBe(true);
    if (!created1.ok) return;

    expect(created1.value.path).toBe("docs/note/ziniu-baze.md");
    expect(created1.value.page.title).toBe("Žinių bazė");
    expect(created1.value.page.tickets).toEqual(["T000001"]);

    const meta1 = fx
      .git(["show", "-s", "--format=%H%n%an <%ae>%n%cn <%ce>%n%s", "HEAD"])
      .trim()
      .split("\n");
    expect(meta1).toEqual([
      created1.value.commit,
      "claude/planner <claude-planner@epilith.invalid>",
      "Owner <owner@example.com>",
      `create note ${created1.value.page.id}: Žinių bazė`,
    ]);

    // Case-insensitive clash: pre-existing file differing in case causes -<id> suffix.
    writeFileSync(join(fx.repoDir, "docs", "note", "Clash.md"), "existing\n");
    const createdClash = await repo.createPage(
      {
        type: "note",
        title: "clash",
        created: "2026-12-25",
      },
      { kind: "user" },
    );
    expect(createdClash.ok).toBe(true);
    if (!createdClash.ok) return;
    expect(createdClash.value.path).toBe(
      `docs/note/clash-${createdClash.value.page.id.toLowerCase()}.md`,
    );
    expect(
      readFileSync(join(fx.repoDir, "docs", "note", "Clash.md"), "utf8"),
    ).toBe("existing\n");

    // Diary page includes <created>-<slug>.md
    const diary = await repo.createPage(
      {
        type: "diary",
        title: "Daily Log",
        created: "2026-12-25",
        body: "Today was productive.\n",
      },
      { kind: "user" },
    );
    expect(diary.ok).toBe(true);
    if (!diary.ok) return;
    expect(diary.value.path).toBe("docs/diary/2026-12-25-daily-log.md");

    // Emoji-only title falls back to lower-case ID
    const emoji = await repo.createPage(
      {
        type: "note",
        title: "🎉✨",
        created: "2026-12-25",
      },
      { kind: "user" },
    );
    expect(emoji.ok).toBe(true);
    if (!emoji.ok) return;
    expect(emoji.value.path).toBe(
      `docs/note/${emoji.value.page.id.toLowerCase()}.md`,
    );

    // Explicit path refused if already taken (exact or case-only)
    const explicitTaken = await repo.createPage(
      {
        type: "note",
        title: "Dup",
        created: "2026-12-25",
        path: "docs/note/ZINIU-BAZE.md",
      },
      { kind: "user" },
    );
    expect(explicitTaken.ok).toBe(false);
    if (!explicitTaken.ok) {
      expect(explicitTaken.error.code).toBe("PATH_EXISTS");
    }
  });

  it("moves a page creating missing folders, preserving permissions and unrelated staged files, and refuses clashes", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const created = await repo.createPage(
      {
        type: "note",
        title: "Movable",
        created: "2026-12-25",
        body: "Keep me intact.\n",
      },
      { kind: "user" },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    chmodSync(join(fx.repoDir, created.value.path), 0o640);

    // Stage an unrelated file to verify move does not commit or unstage it.
    writeFileSync(join(fx.repoDir, "unrelated.txt"), "staged\n");
    fx.git(["add", "--", "unrelated.txt"]);

    // Case-only rename must be refused.
    const caseOnly = await repo.movePage(
      created.value.page.id,
      created.value.page.version,
      "docs/note/MOVABLE.md",
      { kind: "user" },
    );
    expect(caseOnly.ok).toBe(false);
    if (!caseOnly.ok) {
      expect(caseOnly.error.code).toBe("PATH_EXISTS");
    }

    // Move into nested missing folders.
    const moved = await repo.movePage(
      created.value.page.id,
      created.value.page.version,
      "docs/archive/2026/moved-page.md",
      { kind: "named", name: "claude/planner" },
    );
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;

    expect(moved.value.path).toBe("docs/archive/2026/moved-page.md");
    expect(existsSync(join(fx.repoDir, created.value.path))).toBe(false);
    expect(existsSync(join(fx.repoDir, moved.value.path))).toBe(true);
    expect(statSync(join(fx.repoDir, moved.value.path)).mode & 0o777).toBe(
      0o640,
    );

    const commitInfo = fx
      .git(["show", "--name-status", "--format=%an <%ae> | %s", "HEAD"])
      .trim()
      .split("\n");
    expect(commitInfo[0]).toBe(
      `claude/planner <claude-planner@epilith.invalid> | move note ${created.value.page.id}: Movable`,
    );
    expect(commitInfo.at(-1)).toMatch(
      /^R100\tdocs\/note\/movable\.md\tdocs\/archive\/2026\/moved-page\.md$/,
    );

    // Unrelated staged file untouched.
    expect(fx.git(["status", "--porcelain=v1"])).toBe("A  unrelated.txt\n");
  });

  it("deletes a page in one commit while preserving unrelated staged files", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const created = await repo.createPage(
      {
        type: "note",
        title: "Temporary",
        created: "2026-12-25",
        body: "Goodbye.\n",
      },
      { kind: "user" },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    writeFileSync(join(fx.repoDir, "keep-staged.txt"), "staged\n");
    fx.git(["add", "--", "keep-staged.txt"]);

    const deleted = await repo.deletePage(
      created.value.page.id,
      created.value.page.version,
      { kind: "named", name: "claude/planner" },
    );
    expect(deleted.ok).toBe(true);
    if (!deleted.ok) return;

    expect(deleted.value.path).toBe(created.value.path);
    expect(existsSync(join(fx.repoDir, created.value.path))).toBe(false);

    const commitSummary = fx
      .git(["show", "--name-status", "--format=%an <%ae> | %s", "HEAD"])
      .trim()
      .split("\n");
    expect(commitSummary[0]).toBe(
      `claude/planner <claude-planner@epilith.invalid> | delete note ${created.value.page.id}: Temporary`,
    );
    expect(commitSummary.at(-1)).toBe(`D\t${created.value.path}`);
    expect(fx.git(["status", "--porcelain=v1"])).toBe("A  keep-staged.txt\n");

    const readAfter = await repo.readPage(created.value.page.id);
    expect(readAfter.ok).toBe(false);
    if (!readAfter.ok) {
      expect(readAfter.error.code).toBe("PAGE_NOT_FOUND");
    }
  });

  it("works in a repo path with spaces and quotes and in a git worktree", async () => {
    const fx = trackFixture(
      createTestRepo({
        dirName: 'my "planning" repo',
        initialCommit: true,
      }),
    );

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const created = await opened.value.createPage(
      {
        type: "note",
        title: "Quoted Path Test",
        created: "2026-12-25",
        path: 'docs/note/my "quoted" page.md',
        body: "Works fine.\n",
      },
      { kind: "user" },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.path).toBe('docs/note/my "quoted" page.md');

    // Also create and edit in a git worktree
    const wtDir = join(fx.baseDir, "worktree copy");
    fx.git(["worktree", "add", "-b", "wt-edits", wtDir]);
    const openedWt = await openRepo(wtDir, { gitEnv: fx.gitEnv });
    expect(openedWt.ok).toBe(true);
    if (!openedWt.ok) return;

    const wtPage = await openedWt.value.createPage(
      {
        type: "note",
        title: "From Worktree",
        created: "2026-12-25",
      },
      { kind: "named", name: "claude/coder" },
    );
    expect(wtPage.ok).toBe(true);
    if (!wtPage.ok) return;
    expect(existsSync(join(wtDir, wtPage.value.path))).toBe(true);
  });

  it("refuses unsafe paths, symlinks, and dash-prefixed filenames in createPage and movePage", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const outsideDir = join(fx.baseDir, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "ext.md"), "ext\n");
    symlinkSync(outsideDir, join(fx.repoDir, "docs", "symdir"));
    symlinkSync(
      join(outsideDir, "ext.md"),
      join(fx.repoDir, "docs", "symfile.md"),
    );

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    const seed = await repo.createPage(
      { type: "note", title: "Seed", created: "2026-12-25" },
      { kind: "user" },
    );
    expect(seed.ok).toBe(true);
    if (!seed.ok) return;

    const refusedPaths = [
      "../x.md",
      "/tmp/x.md",
      "docs/../x.md",
      "docs/symdir/x.md",
      "docs/symfile.md",
      "docs/-flag.md",
      "-flag.md",
    ];

    for (const badPath of refusedPaths) {
      const c = await repo.createPage(
        { type: "note", title: "Bad", created: "2026-12-25", path: badPath },
        { kind: "user" },
      );
      expect(c.ok, `createPage should refuse ${badPath}`).toBe(false);

      const m = await repo.movePage(
        seed.value.page.id,
        seed.value.page.version,
        badPath,
        { kind: "user" },
      );
      expect(m.ok, `movePage should refuse ${badPath}`).toBe(false);
    }
  });

  it("treats glob-like filenames (*.md and a[1].md) literally across create, change, move, delete, and failed commit rollback", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const noteDir = join(fx.repoDir, "docs", "note");
    mkdirSync(noteDir, { recursive: true });

    // Bystander file whose name matches BOTH "*.md" and "a[1].md" if treated as globs.
    const bystanderRel = "docs/note/a1.md";
    const bystanderFull = join(fx.repoDir, bystanderRel);
    writeFileSync(bystanderFull, "v1-committed\n");
    fx.git(["add", "--", bystanderRel]);
    fx.git(["commit", "-m", "seed bystander"]);

    // Give bystander both a staged change and an unstaged worktree change.
    writeFileSync(bystanderFull, "v2-staged\n");
    fx.git(["add", "--", bystanderRel]);
    writeFileSync(bystanderFull, "v3-worktree\n");

    const assertBystanderIntact = () => {
      expect(fx.git(["status", "--porcelain=v1"])).toBe(`MM ${bystanderRel}\n`);
      expect(fx.git(["show", `:${bystanderRel}`])).toBe("v2-staged\n");
      expect(readFileSync(bystanderFull, "utf8")).toBe("v3-worktree\n");
    };

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const repo = opened.value;

    // 1. Create docs/note/*.md
    const createdStar = await repo.createPage(
      {
        type: "note",
        title: "Star Page",
        created: "2026-12-25",
        path: "docs/note/*.md",
        body: "star v1\n",
      },
      { kind: "user" },
    );
    expect(createdStar.ok).toBe(true);
    if (!createdStar.ok) return;
    assertBystanderIntact();

    // 2. Change docs/note/*.md
    const changedStar = await repo.changePage(
      createdStar.value.page.id,
      createdStar.value.page.version,
      { body: "star v2\n" },
      { kind: "user" },
    );
    expect(changedStar.ok && changedStar.value.changed).toBe(true);
    if (!changedStar.ok || !changedStar.value.changed) return;
    assertBystanderIntact();

    // 3. Move docs/note/*.md -> docs/note/a[1].md
    const movedBracket = await repo.movePage(
      createdStar.value.page.id,
      changedStar.value.page.version,
      "docs/note/a[1].md",
      { kind: "user" },
    );
    expect(movedBracket.ok).toBe(true);
    if (!movedBracket.ok) return;
    assertBystanderIntact();

    // 4. Failed commit & rollback on docs/note/a[1].md AND creating docs/note/*.md
    const hooksDir = join(fx.repoDir, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "pre-commit");
    writeFileSync(hookPath, "#!/bin/sh\nexit 1\n");
    chmodSync(hookPath, 0o755);

    const failedChange = await repo.changePage(
      createdStar.value.page.id,
      movedBracket.value.page.version,
      { body: "should rollback\n" },
      { kind: "user" },
    );
    expect(failedChange.ok).toBe(false);
    assertBystanderIntact();

    const failedCreate = await repo.createPage(
      {
        type: "note",
        title: "Fail Star",
        created: "2026-12-25",
        path: "docs/note/*.md",
      },
      { kind: "user" },
    );
    expect(failedCreate.ok).toBe(false);
    assertBystanderIntact();

    // Remove hook and delete docs/note/a[1].md
    writeFileSync(hookPath, "#!/bin/sh\nexit 0\n");
    const deletedBracket = await repo.deletePage(
      createdStar.value.page.id,
      movedBracket.value.page.version,
      { kind: "user" },
    );
    expect(deletedBracket.ok).toBe(true);
    assertBystanderIntact();
  });
});
