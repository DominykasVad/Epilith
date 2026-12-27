import { afterEach, describe, expect, it } from "vitest";
import { pageVersion } from "../../../src/engine/page/index.js";
import { samplePageText } from "./helpers.js";
import {
  type HistoryFixture,
  historyFixture,
  must,
  PLANNER,
} from "./history-helpers.js";

const A = "AAAAAAA";
const B = "BBBBBBB";
const fixtures: HistoryFixture[] = [];

async function setup(): Promise<HistoryFixture> {
  const fx = await historyFixture();
  fixtures.push(fx);
  return fx;
}

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.cleanup();
  }
});

const pageA = (body: string, title = "Page A") =>
  samplePageText({ id: A, type: "design", title, body });
const pageB = (body: string) =>
  samplePageText({ id: B, title: "Page B", body });
const versionOf = (text: string) => pageVersion(Buffer.from(text));

describe("listDeletedPages", () => {
  it("lists deleted pages, newest deletion first, until they are back", async () => {
    const fx = await setup();
    expect(must(await fx.repo.listDeletedPages())).toEqual([]);
    const first = fx.commit({
      "docs/a.md": pageA("1"),
      "docs/b.md": pageB("1"),
    });
    const moved = fx.commit({
      "docs/a.md": null,
      "docs/new/a.md": pageA("2", "Newer"),
    });
    expect(must(await fx.repo.listDeletedPages())).toEqual([]);

    // The later deletion has the older date: the history decides, not the date.
    const deletedA = must(
      await fx.repo.deletePage(A, versionOf(pageA("2", "Newer")), PLANNER),
    );
    fx.write({ "docs/b.md": null });
    fx.git(["add", "-A"]);
    fx.git(["commit", "-q", "-m", "x", "--date=2001-01-01T00:00:00Z"]);
    const deletionB = fx.git(["rev-parse", "HEAD"]).trim();

    expect(must(await fx.repo.listDeletedPages())).toEqual([
      {
        id: B,
        type: "note",
        title: "Page B",
        path: "docs/b.md",
        lastReadableCommit: first,
        committed: true,
        deletion: {
          commit: deletionB,
          date: expect.stringMatching(/^2001-01-01T/),
          writer: { kind: "user", name: "Repo Owner" },
        },
      },
      {
        id: A,
        type: "design",
        title: "Newer",
        path: "docs/new/a.md",
        lastReadableCommit: moved,
        committed: true,
        deletion: {
          commit: deletedA.commit,
          date: expect.any(String),
          writer: PLANNER,
        },
      },
    ]);

    fx.commit({ "docs/again.md": pageA("3") });
    expect(must(await fx.repo.listDeletedPages())).toMatchObject([{ id: B }]);
  });

  it("puts a deletion that isn't committed first, without writer or date", async () => {
    const fx = await setup();
    const first = fx.commit({
      "docs/a.md": pageA("1"),
      "docs/b.md": pageB("1"),
    });
    fx.commit({ "docs/b.md": null });
    fx.write({ "docs/a.md": null });
    const deleted = must(await fx.repo.listDeletedPages());
    expect(deleted[0]).toEqual({
      id: A,
      type: "design",
      title: "Page A",
      path: "docs/a.md",
      lastReadableCommit: first,
      committed: false,
    });
    expect(deleted.map((page) => page.id)).toEqual([A, B]);
  });

  it("doesn't list a page whose header is broken or whose file is too large", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1") });
    for (const text of ["broken", pageA("x".repeat(2 * 1024 * 1024))]) {
      fx.write({ "docs/a.md": text });
      expect(must(await fx.repo.listDeletedPages())).toEqual([]);
      fx.commit({});
      expect(must(await fx.repo.listDeletedPages())).toEqual([]);
    }
    fx.commit({ "docs/a.md": null });
    expect(must(await fx.repo.listDeletedPages())).toMatchObject([
      { id: A, title: "Page A", type: "design", committed: true },
    ]);
  });

  it("finds the deletion behind a change on a parallel branch, and a page a merge dropped", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1") });
    fx.git(["checkout", "-q", "-b", "side"]);
    const changed = fx.commit({
      "docs/a.md": pageA("side"),
      "docs/b.md": pageB("side"),
    });
    fx.git(["checkout", "-q", "main"]);
    const deletion = fx.commit({ "docs/a.md": null });
    fx.git(["merge", "-q", "-s", "ours", "side", "-m", "ours"]);

    const deleted = must(await fx.repo.listDeletedPages());
    expect(deleted.find((page) => page.id === A)).toMatchObject({
      lastReadableCommit: changed,
      deletion: { commit: deletion },
    });
    const dropped = deleted.find((page) => page.id === B);
    expect(dropped).toMatchObject({ path: "docs/b.md", committed: true });
    expect(dropped).not.toHaveProperty("deletion");
  });
});
