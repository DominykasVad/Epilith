import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FILE_BYTES } from "../../../src/engine/page/index.js";
import {
  openRepo,
  resolveSafeDocsPath,
  validateRepoPath,
} from "../../../src/engine/repo/index.js";
import {
  createTestRepo,
  samplePageText,
  type TestRepoFixture,
} from "./helpers.js";

const fixtures: TestRepoFixture[] = [];
const extraDirs: string[] = [];

function trackFixture(fixture: TestRepoFixture): TestRepoFixture {
  fixtures.push(fixture);
  return fixture;
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
  while (extraDirs.length > 0) {
    const dir = extraDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("openRepo", () => {
  it("finds the top folder from a nested subfolder and opens a worktree", async () => {
    const fx = trackFixture(createTestRepo({ initialCommit: true }));
    const nested = join(fx.repoDir, "docs", "notes", "deep");
    mkdirSync(nested, { recursive: true });

    const opened = await openRepo(nested, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.value.root).toBe(realpathSync(fx.repoDir));
      expect(opened.value.gitCommonDir).toBe(
        realpathSync(join(fx.repoDir, ".git")),
      );
    }

    // Create a git worktree sharing the same git common dir
    const wtDir = join(fx.baseDir, "wt");
    fx.git(["worktree", "add", "-b", "wt-branch", wtDir]);
    mkdirSync(join(wtDir, "docs"), { recursive: true });

    const openedWt = await openRepo(wtDir, { gitEnv: fx.gitEnv });
    expect(openedWt.ok).toBe(true);
    if (openedWt.ok) {
      expect(openedWt.value.root).toBe(realpathSync(wtDir));
      expect(openedWt.value.gitCommonDir).toBe(
        realpathSync(join(fx.repoDir, ".git")),
      );
      expect(openedWt.value.gitDir).not.toBe(openedWt.value.gitCommonDir);
    }
  });

  it("refuses a non-repo folder, a bare repo, missing docs, and symlinked docs", async () => {
    const plainDir = mkdtempSync(join(tmpdir(), "epilith-not-repo-"));
    extraDirs.push(plainDir);
    const notRepo = await openRepo(plainDir);
    expect(notRepo.ok).toBe(false);
    if (!notRepo.ok) {
      expect(notRepo.error.code).toBe("NOT_A_GIT_REPO");
    }

    const fx = trackFixture(createTestRepo({ createDocs: false }));
    const noDocs = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(noDocs.ok).toBe(false);
    if (!noDocs.ok) {
      expect(noDocs.error.code).toBe("MISSING_DOCS_DIR");
    }

    const outsideDocs = join(fx.baseDir, "outside-docs");
    mkdirSync(outsideDocs);
    symlinkSync(outsideDocs, join(fx.repoDir, "docs"));
    const symlinkDocs = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(symlinkDocs.ok).toBe(false);
    if (!symlinkDocs.ok) {
      expect(symlinkDocs.error.code).toBe("SYMLINK_NOT_ALLOWED");
    }

    const bareDir = join(fx.baseDir, "bare.git");
    fx.git(["init", "--bare", bareDir], fx.baseDir);
    const bare = await openRepo(bareDir, { gitEnv: fx.gitEnv });
    expect(bare.ok).toBe(false);
    if (!bare.ok) {
      expect(bare.error.code).toBe("BARE_REPO");
    }
  });

  it("opens a repository whose folder name ends in a space", async () => {
    const fx = trackFixture(
      createTestRepo({
        dirName: "planning trailing space ",
        initialCommit: true,
      }),
    );

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.value.root).toBe(realpathSync(fx.repoDir));
      expect(opened.value.root.endsWith(" ")).toBe(true);
      const listed = await opened.value.listPages();
      expect(listed.ok).toBe(true);
    }
  });
});

describe("validateRepoPath and resolveSafeDocsPath", () => {
  it("refuses traversal, absolute, backslash, control chars, dot segments, and leading dashes", () => {
    const badPaths = [
      "",
      "../x.md",
      "docs/../x.md",
      "docs/./x.md",
      "/etc/passwd",
      "/docs/a.md",
      "C:/docs/a.md",
      "notes/a.md",
      "docs/a\\b.md",
      "docs/bad\nname.md",
      "docs/bad\u0000name.md",
      "docs/.hidden.md",
      "docs/.hidden/a.md",
      "docs/-flag.md",
      "docs/-dir/a.md",
      "-flag.md",
      "docs/no-ext.txt",
      "docs//double.md",
      "docs/a/",
    ];

    for (const p of badPaths) {
      const res = validateRepoPath(p);
      expect(res.ok, `expected "${p}" to be refused`).toBe(false);
    }

    expect(validateRepoPath("docs/note/my page.md").ok).toBe(true);
    expect(validateRepoPath('docs/note/my "quoted" page.md').ok).toBe(true);
  });

  it("refuses symlinked files and folders inside docs", async () => {
    const fx = trackFixture(createTestRepo());
    const outsideDir = join(fx.baseDir, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "secret.md"), "secret");

    symlinkSync(outsideDir, join(fx.repoDir, "docs", "link-dir"));
    symlinkSync(
      join(outsideDir, "secret.md"),
      join(fx.repoDir, "docs", "link-file.md"),
    );

    const viaDir = await resolveSafeDocsPath(
      fx.repoDir,
      "docs/link-dir/page.md",
    );
    expect(viaDir.ok).toBe(false);
    if (!viaDir.ok) {
      expect(viaDir.error.code).toBe("SYMLINK_NOT_ALLOWED");
    }

    const viaFile = await resolveSafeDocsPath(fx.repoDir, "docs/link-file.md");
    expect(viaFile.ok).toBe(false);
    if (!viaFile.ok) {
      expect(viaFile.error.code).toBe("SYMLINK_NOT_ALLOWED");
    }
  });
});

describe("listPages and readPage", () => {
  it("lists nested markdown pages, skips symlinks and dot entries, and reports problems and duplicates", async () => {
    const fx = trackFixture(createTestRepo());
    const docsDir = join(fx.repoDir, "docs");

    mkdirSync(join(docsDir, "note", "sub"), { recursive: true });
    mkdirSync(join(docsDir, ".hidden"), { recursive: true });

    writeFileSync(
      join(docsDir, "note", "first.md"),
      samplePageText({ id: "P000001", title: "First" }),
    );
    writeFileSync(
      join(docsDir, "note", "sub", "second.md"),
      samplePageText({ id: "P000002", title: "Second" }),
    );
    writeFileSync(join(docsDir, "note", "readme.txt"), "not markdown");
    writeFileSync(
      join(docsDir, ".dotfile.md"),
      samplePageText({ id: "P000003", title: "Hidden File" }),
    );
    writeFileSync(
      join(docsDir, ".hidden", "nested.md"),
      samplePageText({ id: "P000004", title: "Hidden Dir" }),
    );

    // Symlinks to skip
    const outsideDir = join(fx.baseDir, "outside");
    mkdirSync(outsideDir);
    writeFileSync(
      join(outsideDir, "ext.md"),
      samplePageText({ id: "P000005", title: "External" }),
    );
    symlinkSync(join(outsideDir, "ext.md"), join(docsDir, "sym-file.md"));
    symlinkSync(outsideDir, join(docsDir, "sym-dir"));

    // Unreadable page
    writeFileSync(join(docsDir, "broken.md"), "no frontmatter here\n");

    // Duplicate ID across two files
    writeFileSync(
      join(docsDir, "dup-a.md"),
      samplePageText({ id: "D000001", title: "Dup A" }),
    );
    writeFileSync(
      join(docsDir, "dup-b.md"),
      samplePageText({ id: "D000001", title: "Dup B" }),
    );

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const listed = await opened.value.listPages();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;

    expect(listed.value.pages.map((p) => [p.page.id, p.path])).toEqual([
      ["P000001", "docs/note/first.md"],
      ["P000002", "docs/note/sub/second.md"],
    ]);

    const brokenProblem = listed.value.problems.find(
      (p) => p.path === "docs/broken.md",
    );
    expect(brokenProblem?.error.code).toBe("PAGE_ERROR");

    const dupProblem = listed.value.problems.find(
      (p) => p.error.code === "DUPLICATE_ID",
    );
    expect(dupProblem).toBeDefined();
    expect(dupProblem?.paths).toEqual(["docs/dup-a.md", "docs/dup-b.md"]);
    expect(dupProblem?.error.message).toContain("docs/dup-a.md");
    expect(dupProblem?.error.message).toContain("docs/dup-b.md");

    // readPage returns page, text, path, version
    const read = await opened.value.readPage("P000001");
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.page.title).toBe("First");
      expect(read.value.path).toBe("docs/note/first.md");
      expect(read.value.version).toBe(read.value.page.version);
      expect(read.value.text).toContain("title: First");
    }

    // readPage refuses duplicate IDs naming both files
    const readDup = await opened.value.readPage("D000001");
    expect(readDup.ok).toBe(false);
    if (!readDup.ok) {
      expect(readDup.error.code).toBe("DUPLICATE_ID");
      expect(readDup.error.paths).toEqual(["docs/dup-a.md", "docs/dup-b.md"]);
      expect(readDup.error.message).toContain("docs/dup-a.md");
      expect(readDup.error.message).toContain("docs/dup-b.md");
    }
  });

  it("checks file size before reading oversized files", async () => {
    const fx = trackFixture(createTestRepo());
    const hugePath = join(fx.repoDir, "docs", "huge.md");
    // Sparse file exceeding MAX_FILE_BYTES (fast to create, caught by stat before read)
    writeFileSync(hugePath, "");
    truncateSync(hugePath, MAX_FILE_BYTES + 1);

    const opened = await openRepo(fx.repoDir, { gitEnv: fx.gitEnv });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const listed = await opened.value.listPages();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;

    expect(listed.value.pages).toEqual([]);
    expect(listed.value.problems).toHaveLength(1);
    expect(listed.value.problems[0]?.error.code).toBe("FILE_TOO_LARGE");
  });
});
