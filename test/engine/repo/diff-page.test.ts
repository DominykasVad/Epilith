import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffTexts } from "../../../src/engine/index.js";
import { pageVersion } from "../../../src/engine/page/index.js";
import { samplePageText } from "./helpers.js";
import {
  type HistoryFixture,
  historyFixture,
  must,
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
  samplePageText({ id: A, title, body });
const pageB = (body: string) =>
  samplePageText({ id: B, title: "Page B", body });
const versionOf = (text: string) => pageVersion(Buffer.from(text));

describe("diffPage", () => {
  it("compares old versions, across a move, and the file with its uncommitted edit", async () => {
    const fx = await setup();
    const texts = [pageA("1\n"), pageA("2\n", "Second"), pageA("3\n")] as const;
    const first = fx.commit({ "docs/a.md": texts[0] });
    const second = fx.commit({ "docs/a.md": null, "docs/b.md": texts[1] });
    const sides = [
      { path: "docs/a.md", title: "Page A", version: versionOf(texts[0]) },
      { path: "docs/b.md", title: "Second", version: versionOf(texts[1]) },
      { path: "docs/b.md", title: "Page A", version: versionOf(texts[2]) },
    ].map((side) => ({ ...side, readable: true }));
    const expected = async (from: 0 | 1 | 2, to: 0 | 1 | 2) => {
      const diff = await diffTexts(
        Buffer.from(texts[from]),
        Buffer.from(texts[to]),
      );
      return {
        ok: true,
        value: {
          from: sides[from],
          to: sides[to],
          diff: diff.ok ? diff.value : null,
        },
      };
    };

    expect(await fx.repo.diffPage(A, first, second)).toEqual(
      await expected(0, 1),
    );
    expect(await fx.repo.diffPage(A, first, "current")).toEqual(
      await expected(0, 1),
    );
    fx.write({ "docs/b.md": texts[2] });
    expect(await fx.repo.diffPage(A, second, "current")).toEqual(
      await expected(1, 2),
    );
    expect(await fx.repo.diffPage(A, "current", first)).toEqual(
      await expected(2, 0),
    );
    expect(must(await fx.repo.diffPage(A, second, second)).diff.hunks).toEqual(
      [],
    );
  });

  it("compares a side with a broken header as text", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1") });
    fx.write({ "docs/a.md": "broken\n" });
    const broken = {
      path: "docs/a.md",
      title: "Page A",
      version: versionOf("broken\n"),
      readable: false,
    };
    const uncommitted = must(await fx.repo.diffPage(A, first, "current"));
    expect(uncommitted).toMatchObject({
      from: { readable: true },
      to: broken,
      diff: { added: 1 },
    });
    const commit = fx.commit({});
    expect(must(await fx.repo.diffPage(A, first, "current"))).toEqual(
      uncommitted,
    );
    expect(must(await fx.repo.diffPage(A, first, commit))).toEqual(uncommitted);
  });

  it("refuses a deletion and names the version before it", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1") });
    const refused = {
      ok: false,
      error: {
        code: "VERSION_DELETED",
        previousCommit: first,
        message: expect.stringMatching(`^The "to" side: .*${first}`),
      },
    };
    fx.write({ "docs/a.md": null });
    expect(await fx.repo.diffPage(A, first, "current")).toMatchObject(refused);
    const deletion = fx.commit({});
    expect(await fx.repo.diffPage(A, first, "current")).toMatchObject(refused);
    expect(await fx.repo.diffPage(A, first, deletion)).toMatchObject(refused);
  });

  it("says which side can't be compared", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1") });
    const other = fx.commit({ "docs/b.md": pageB("1") });
    for (const [commit, code] of [
      ["HEAD", "INVALID_INPUT"],
      ["--all", "INVALID_INPUT"],
      [first.slice(0, 10), "INVALID_INPUT"],
      [other, "VERSION_NOT_FOUND"],
    ] as const) {
      expect(await fx.repo.diffPage(A, commit, first)).toMatchObject({
        error: { code, message: expect.stringContaining('"from"') },
      });
      expect(await fx.repo.diffPage(A, first, commit)).toMatchObject({
        error: { code, message: expect.stringContaining('"to"') },
      });
    }
    expect(await fx.repo.diffPage("nope", first, first)).toMatchObject({
      error: { code: "INVALID_ID" },
    });
    expect(
      await fx.repo.diffPage("CCCCCCC", "current", "current"),
    ).toMatchObject({ error: { code: "PAGE_NOT_FOUND" } });

    writeFileSync(join(fx.repoDir, "docs/a.md"), Buffer.from([0xff, 0x0a]));
    expect(await fx.repo.diffPage(A, first, "current")).toMatchObject({
      error: {
        code: "PAGE_ERROR",
        path: "docs/a.md",
        message: expect.stringContaining('"to"'),
      },
    });
    fx.write({ "docs/a.md": pageA("x".repeat(2 * 1024 * 1024)) });
    expect(await fx.repo.diffPage(A, "current", first)).toMatchObject({
      error: {
        code: "FILE_TOO_LARGE",
        message: expect.stringContaining('"from"'),
      },
    });
  });
});
