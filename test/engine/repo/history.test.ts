import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pageVersion } from "../../../src/engine/page/index.js";
import { openRepo } from "../../../src/engine/repo/index.js";
import { samplePageText } from "./helpers.js";
import {
  type HistoryFixture,
  historyFixture,
  must,
  outline,
  PLANNER,
} from "./history-helpers.js";

const A = "AAAAAAA";
const B = "BBBBBBB";
const fixtures: HistoryFixture[] = [];

async function setup(extraGitConfig?: string): Promise<HistoryFixture> {
  const fx = await historyFixture(extraGitConfig);
  fixtures.push(fx);
  return fx;
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

const pageA = (body: string, title = "Page A") =>
  samplePageText({ id: A, title, body });
const pageB = (body: string) =>
  samplePageText({ id: B, title: "Page B", body });

describe("pageHistory", () => {
  it("lists what the engine did to a page, then a restore", async () => {
    const fx = await setup();
    const { repo } = fx;
    const created = must(
      await repo.createPage(
        { type: "note", title: "First", created: "2026-12-25", body: "One.\n" },
        PLANNER,
      ),
    );
    const id = created.page.id;
    const original = must(await repo.readPage(id));
    const changed = must(
      await repo.changePage(id, original.version, { title: "Second" }, PLANNER),
    );
    const moved = must(
      await repo.movePage(id, changed.page.version, "docs/new.md", {
        kind: "user",
      }),
    );
    const deleted = must(
      await repo.deletePage(id, moved.page.version, PLANNER),
    );
    fx.write({ "docs/new.md": original.text });
    fx.git(["add", "-A"]);
    const trailer = `Restored-From: ${created.commit}`;
    fx.git(["commit", "-q", "-m", "restore", "-m", `Why.\n${trailer}`]);

    const history = await fx.history(id);
    expect(history.complete).toBe(true);
    expect(history.uncommitted).toBeUndefined();
    const named = { kind: "named", name: "claude/planner" };
    const user = { kind: "user", name: "Repo Owner" };
    expect(history.versions).toMatchObject([
      {
        kind: "restored",
        restoredFrom: created.commit,
        path: "docs/new.md",
        title: "First",
        version: original.version,
        writer: user,
        subject: "restore",
      },
      {
        kind: "deleted",
        commit: deleted.commit,
        path: "docs/new.md",
        title: "Second",
        version: null,
        readable: false,
        writer: named,
      },
      {
        kind: "moved",
        commit: moved.commit,
        fromPath: created.path,
        path: "docs/new.md",
        version: changed.page.version,
        writer: user,
      },
      {
        kind: "changed",
        commit: changed.commit,
        path: created.path,
        title: "Second",
        writer: named,
      },
      {
        kind: "created",
        commit: created.commit,
        path: created.path,
        title: "First",
        version: original.version,
        readable: true,
        writer: named,
      },
    ]);
    expect(history.versions[0]?.date).toMatch(/^\d{4}-\d\d-\d\dT[\d:]{8}\S+$/);

    const limited = must(await repo.pageHistory(id, { limit: 2 }));
    expect(limited.versions).toEqual(history.versions.slice(0, 2));
    expect(limited.complete).toBe(false);
    expect(must(await repo.pageHistory(id, { limit: 5 })).complete).toBe(true);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(await repo.pageHistory(id, { limit })).toMatchObject({
        error: { code: "INVALID_INPUT" },
      });
    }
  });

  it("only takes Restored-From from the last paragraph, as a full hash", async () => {
    const fx = await setup();
    const hash = "c".repeat(40);
    const messages = [
      `Restored-From: ${hash}\n\nLast paragraph.`,
      `Restored-From: ${hash.slice(1)}`,
      `Text.\n\nRestored-From: ${hash}\nOther: line`,
    ];
    fx.commit({ "docs/a.md": pageA("0") });
    for (const [i, message] of messages.entries()) {
      fx.write({ "docs/a.md": pageA(`${i + 1}`) });
      fx.git(["commit", "-qa", "-m", `subject\n\n${message}`]);
    }
    const { versions } = await fx.history(A);
    expect(versions.map((version) => version.kind)).toEqual([
      "restored",
      "changed",
      "changed",
      "created",
    ]);
  });

  it("follows pages that move, change and swap paths", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1"), "docs/b.md": pageB("1") });
    fx.commit({
      "docs/a.md": pageB("1"),
      "docs/b.md": null,
      "docs/sub/a.md": pageA("completely different", "Renamed"),
    });
    fx.commit({
      "docs/sub/a.md": null,
      "docs/last.md": pageA("completely different", "Renamed"),
    });
    fx.commit({ "docs/a.md": pageB("2") });

    expect(outline((await fx.history(A)).versions)).toEqual([
      ["moved", "docs/last.md", "docs/sub/a.md"],
      ["moved", "docs/sub/a.md", "docs/a.md"],
      ["created", "docs/a.md"],
    ]);
    expect(outline((await fx.history(B)).versions)).toEqual([
      ["changed", "docs/a.md"],
      ["moved", "docs/a.md", "docs/b.md"],
      ["created", "docs/b.md"],
    ]);
  });

  it("shows a file renamed by hand as one move by the user", async () => {
    const fx = await setup();
    const { id } = must(
      await fx.repo.createPage(
        { type: "note", title: "First", created: "2026-12-25" },
        PLANNER,
      ),
    ).page;
    renameSync(
      join(fx.repoDir, "docs/note/first.md"),
      join(fx.repoDir, "docs/hand.md"),
    );
    const { version } = must(await fx.repo.readPage(id));
    expect((await fx.history(id)).uncommitted).toEqual({
      path: "docs/hand.md",
      version,
    });

    must(await fx.repo.changePage(id, version, { title: "Next" }, PLANNER));
    const { versions, uncommitted } = await fx.history(id);
    expect(uncommitted).toBeUndefined();
    expect(outline(versions)).toEqual([
      ["changed", "docs/hand.md"],
      ["moved", "docs/hand.md", "docs/note/first.md"],
      ["created", "docs/note/first.md"],
    ]);
    expect(versions[1]?.writer).toEqual({ kind: "user", name: "Repo Owner" });
  });

  it("keeps versions with a broken header, until the path is reused", async () => {
    const fx = await setup();
    const broken = "---\nid: oops\n";
    fx.commit({ "docs/a.md": pageA("1") });
    const brokenCommit = fx.commit({ "docs/a.md": broken });
    fx.commit({ "docs/a.md": `${broken}more` });
    fx.commit({ "docs/a.md": pageA("2") });
    fx.commit({ "docs/a.md": broken });
    fx.commit({ "docs/a.md": pageB("1") });
    fx.commit({ "docs/a.md": null });
    fx.commit({ "docs/a.md": broken });

    const { versions } = await fx.history(A);
    expect(versions.map((v) => [v.kind, v.readable, v.title])).toEqual([
      ["deleted", false, "Page A"],
      ["changed", false, "Page A"],
      ["changed", true, "Page A"],
      ["changed", false, "Page A"],
      ["changed", false, "Page A"],
      ["created", true, "Page A"],
    ]);
    expect(versions[4]?.version).toBe(pageVersion(Buffer.from(broken)));
    expect(outline((await fx.history(B)).versions)).toEqual([
      ["deleted", "docs/a.md"],
      ["created", "docs/a.md"],
    ]);

    const read = must(await fx.repo.readPageVersion(A, brokenCommit));
    expect(read.readable).toBe(false);
    if (read.readable) return;
    expect(Buffer.from(read.bytes).toString()).toBe(broken);
  });

  it("treats an ID changed by hand as another page", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1") });
    const swapped = fx.commit({ "docs/a.md": pageB("1") });
    expect(outline((await fx.history(B)).versions)).toEqual([
      ["created", "docs/a.md"],
    ]);
    expect(outline((await fx.history(A)).versions)).toEqual([
      ["deleted", "docs/a.md"],
      ["created", "docs/a.md"],
    ]);
    expect(await fx.repo.readPageVersion(A, swapped)).toMatchObject({
      error: { code: "VERSION_DELETED", previousCommit: first },
    });
  });

  it("gives a merge an entry only if it made its own content", async () => {
    const fx = await setup();
    const lines = (first: string, last: string) =>
      pageA(`${first}\n${"same\n".repeat(20)}${last}\n`);
    fx.commit({ "docs/a.md": lines("1", "1"), "docs/b.md": pageB("1") });
    fx.git(["checkout", "-q", "-b", "side"]);
    fx.commit({ "docs/a.md": lines("side", "1") });
    fx.git(["checkout", "-q", "main"]);
    fx.commit({ "docs/a.md": lines("1", "main") });
    fx.git(["merge", "-q", "side", "-m", "both"]);

    const { versions } = await fx.history(A);
    expect(versions.map((version) => version.kind)).toEqual([
      "merged",
      "changed",
      "changed",
      "created",
    ]);
    expect(versions[0]?.subject).toBe("both");
    expect(versions[0]?.version).toBe(must(await fx.repo.readPage(A)).version);
    expect((await fx.history(B)).versions).toHaveLength(1);
  });

  it("doesn't blame a merge for a move made on a branch", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1") });
    fx.git(["checkout", "-q", "-b", "side"]);
    fx.commit({ "docs/a.md": pageB("1"), "docs/moved.md": pageA("1") });
    fx.git(["checkout", "-q", "main"]);
    fx.commit({ "docs/a.md": pageA("2") });
    fx.git(["merge", "-q", "--no-commit", "-s", "ours", "side"]);
    fx.commit({ "docs/a.md": pageB("merged"), "docs/moved.md": pageA("1") });

    // Commits of parallel branches have no fixed order.
    const kinds = (await fx.history(A)).versions.map((v) => v.kind);
    expect(kinds.sort()).toEqual(["changed", "created", "moved"]);
    expect((await fx.history(B)).versions.map((v) => v.kind)).toEqual([
      "merged",
      "created",
    ]);
  });

  it("copes with odd names, control characters and git settings", async () => {
    const plain = await setup();
    const odd = await setup(
      "[log]\n  showRoot = false\n[diff]\n  renames = copies\n[color]\n  ui = always",
    );
    const paths = [
      'docs/with "quotes" and spaces.md',
      "docs/Žinių bazė/ąčę.md",
      "docs/star * [1].md",
    ];
    for (const fx of [plain, odd]) {
      const author = ["-c", "user.name=E\u001b[31mvil\u0001:Name"];
      fx.commit({ [paths[0] ?? ""]: pageA("1") }, ...author);
      for (const [i, path] of paths.slice(1).entries()) {
        fx.write({ [paths[i] ?? ""]: null, [path]: pageA("1") });
        fx.git(["add", "-A"]);
        fx.git(["commit", "-q", "-m", "\u001b[2J:100644\u0002\t| end"]);
      }
      const { versions, uncommitted } = await fx.history(A);
      expect(uncommitted).toBeUndefined();
      expect(outline(versions)).toEqual([
        ["moved", paths[2], paths[1]],
        ["moved", paths[1], paths[0]],
        ["created", paths[0]],
      ]);
      expect(versions[0]?.subject).toBe("\u001b[2J:100644\u0002\t| end");
      expect(versions[2]?.writer).toEqual({
        kind: "user",
        name: "E\u001b[31mvil\u0001:Name",
      });
    }
  });

  it("ignores symlinks, hidden files and files that aren't pages", async () => {
    const fx = await setup();
    fx.write({
      "docs/.hidden.md": pageA("1"),
      "docs/.obsidian/a.md": pageA("1"),
      "docs/a.txt": pageA("1"),
      "a.md": pageA("1"),
    });
    symlinkSync("../a.md", join(fx.repoDir, "docs/link.md"));
    fx.commit({});
    expect(await fx.repo.pageHistory(A)).toMatchObject({
      error: { code: "PAGE_NOT_FOUND" },
    });
    expect(await fx.repo.pageHistory("nope")).toMatchObject({
      error: { code: "INVALID_ID" },
    });
  });

  it("reports what is not committed, and leaves it so", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1") });
    const states: [string | null, string | null][] = [
      [pageA("2"), pageVersion(Buffer.from(pageA("2")))],
      ["broken", pageVersion(Buffer.from("broken"))],
      [null, null],
    ];
    for (const [text, version] of states) {
      fx.write({ "docs/a.md": text });
      const before = fx.git(["status", "--porcelain"]);
      const history = await fx.history(A);
      expect(history.versions).toHaveLength(1);
      expect(history.uncommitted).toEqual({ path: "docs/a.md", version });
      expect(fx.git(["status", "--porcelain"])).toBe(before);
    }

    fx.write({ "docs/b.md": pageB("1"), ".gitignore": "b.md\n" });
    expect(await fx.history(B)).toEqual({
      versions: [],
      complete: true,
      uncommitted: {
        path: "docs/b.md",
        version: pageVersion(Buffer.from(pageB("1"))),
      },
    });
  });

  it("has an empty history without commits, and an incomplete one in a shallow clone", async () => {
    const fx = await setup();
    const empty = join(fx.baseDir, "empty");
    mkdirSync(join(empty, "docs"), { recursive: true });
    fx.git(["init", "-q", empty]);
    const emptyRepo = must(await openRepo(empty, { gitEnv: fx.gitEnv }));
    expect(await emptyRepo.pageHistory(A)).toMatchObject({
      error: { code: "PAGE_NOT_FOUND" },
    });

    fx.commit({ "docs/a.md": pageA("1") });
    fx.commit({ "docs/a.md": pageA("2") });
    const clone = join(fx.baseDir, "clone");
    fx.git(["clone", "-q", "--depth=1", `file://${fx.repoDir}`, clone]);
    const shallow = must(await openRepo(clone, { gitEnv: fx.gitEnv }));
    const history = must(await shallow.pageHistory(A));
    expect(history.complete).toBe(false);
    expect(outline(history.versions)).toEqual([["created", "docs/a.md"]]);
  });
});
