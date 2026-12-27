import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { pageVersion } from "../../../src/engine/page/index.js";
import { acquireRepoLock } from "../../../src/engine/repo/index.js";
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
const PATH = "docs/a.md";
const ELSEWHERE = "docs/elsewhere.md";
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

const pageA = (body: string) =>
  samplePageText({ id: A, title: `Page A ${body}`, body });
const pageB = samplePageText({ id: B, title: "Page B" });
const versionOf = (text: string) => pageVersion(Buffer.from(text));
const read = (fx: HistoryFixture, path: string) =>
  readFileSync(join(fx.repoDir, path), "utf8");
const snapshot = (fx: HistoryFixture) => [
  fx.git(["rev-parse", "HEAD"]),
  fx.git(["ls-files", "-s"]),
  fx.git(["status", "--porcelain", "-uall"]),
];

describe("restorePage", () => {
  it("brings the first of several versions back", async () => {
    const fx = await setup();
    const first = fx.commit({ [PATH]: pageA("1") });
    fx.commit({ [PATH]: pageA("2") });
    fx.commit({ [PATH]: pageA("3") });

    // Upper case is the same hash, but the history must still recognize it.
    const restored = must(
      await fx.repo.restorePage(
        A,
        first.toUpperCase(),
        versionOf(pageA("3")),
        PLANNER,
      ),
    );

    expect(restored).toMatchObject({ changed: true, path: PATH });
    expect(read(fx, PATH)).toBe(pageA("1"));
    const { versions } = await fx.history(A);
    expect(versions).toHaveLength(4);
    expect(versions[0]).toMatchObject({
      kind: "restored",
      restoredFrom: first,
      commit: restored.commit,
      writer: PLANNER,
    });
  });

  it.each([true, false])(
    "restores a deleted page at its last path (deletion committed: %s)",
    async (committed) => {
      const fx = await setup();
      const first = fx.commit({ "docs/old.md": pageA("1") });
      fx.commit({ "docs/old.md": null, "docs/last/a.md": pageA("2") });
      fx.write({ "docs/last/a.md": null });
      if (committed) {
        fx.commit({});
      }

      must(await fx.repo.restorePage(A, first, null, PLANNER));

      expect(read(fx, "docs/last/a.md")).toBe(pageA("1"));
      expect(outline((await fx.history(A)).versions)).toEqual([
        ["restored", "docs/last/a.md"],
        ["deleted", "docs/last/a.md"],
        ["moved", "docs/last/a.md", "docs/old.md"],
        ["created", "docs/old.md"],
      ]);
      expect(must(await fx.repo.listDeletedPages())).toEqual([]);
      expect(fx.git(["status", "--porcelain"])).toBe("");
    },
  );

  it("needs another path if the last one is taken", async () => {
    const fx = await setup();
    const first = fx.commit({ [PATH]: pageA("1") });
    fx.commit({ [PATH]: null });
    fx.commit({ [PATH]: pageB });
    const before = snapshot(fx);

    expect(await fx.repo.restorePage(A, first, null, PLANNER)).toMatchObject({
      error: { code: "PATH_EXISTS", path: PATH },
    });
    expect(snapshot(fx)).toEqual(before);

    must(
      await fx.repo.restorePage(A, first, null, PLANNER, { path: ELSEWHERE }),
    );
    expect(read(fx, PATH)).toBe(pageB);
    expect(read(fx, ELSEWHERE)).toBe(pageA("1"));
  });

  it("refuses anything but a readable version from the page's own history", async () => {
    const fx = await setup();
    const first = fx.commit({ [PATH]: pageA("1") });
    const other = fx.commit({ "docs/b.md": pageB });
    const broken = fx.commit({ [PATH]: "broken" });
    const deletion = fx.commit({ [PATH]: null });
    const before = snapshot(fx);
    for (const [commit, code] of [
      ["HEAD", "INVALID_INPUT"],
      ["main", "INVALID_INPUT"],
      ["--all", "INVALID_INPUT"],
      [first.slice(0, 12), "INVALID_INPUT"],
      [other, "VERSION_NOT_FOUND"],
      [deletion, "VERSION_DELETED"],
      [broken, "PAGE_ERROR"],
    ] as const) {
      const result = await fx.repo.restorePage(A, commit, null, PLANNER);
      expect(result).toMatchObject({ ok: false, error: { code } });
      if (commit === broken && !result.ok) {
        const why = result.error.pageError?.message ?? "missing";
        expect(result.error.message).toContain(why);
      }
    }
    expect(snapshot(fx)).toEqual(before);
    expect(existsSync(join(fx.repoDir, PATH))).toBe(false);
  });

  it("refuses an existing page without its current version", async () => {
    const fx = await setup();
    const first = fx.commit({ [PATH]: pageA("1") });
    fx.commit({ [PATH]: pageA("2") });
    for (const baseVersion of [null, versionOf(pageA("1"))]) {
      expect(
        await fx.repo.restorePage(A, first, baseVersion, PLANNER),
      ).toMatchObject({
        error: { code: "CONFLICT", currentVersion: versionOf(pageA("2")) },
      });
    }
  });
});

describe("restoring a page that is not deleted but can't be found", () => {
  it.each([true, false])(
    "refuses while its header is broken (committed: %s)",
    async (committed) => {
      const fx = await setup();
      const first = fx.commit({ [PATH]: pageA("1") });
      fx.write({ [PATH]: "broken" });
      if (committed) {
        fx.commit({});
      }
      const before = snapshot(fx);

      for (const baseVersion of [null, versionOf(pageA("1"))]) {
        for (const options of [{}, { path: ELSEWHERE }, { path: PATH }]) {
          expect(
            await fx.repo.restorePage(A, first, baseVersion, PLANNER, options),
          ).toMatchObject({
            ok: false,
            error: {
              code: "PAGE_ERROR",
              path: PATH,
              message: expect.stringMatching(
                /docs\/a\.md.*header can't be read.*Repair.*delete/,
              ),
            },
          });
        }
      }
      expect(snapshot(fx)).toEqual(before);
      expect(read(fx, PATH)).toBe("broken");
      expect(existsSync(join(fx.repoDir, ELSEWHERE))).toBe(false);
    },
  );

  it.each([
    ["another page took its place", "broken", pageB],
    ["another page took the place of a readable one", pageA("2"), pageB],
    ["its broken file was removed", "broken", null],
  ])(
    "refuses to put it in git twice: %s, not committed",
    async (_name, atHead, onDisk) => {
      const fx = await setup();
      const first = fx.commit({ [PATH]: pageA("1") });
      fx.commit({ [PATH]: atHead });
      fx.write({ [PATH]: onDisk });
      const before = snapshot(fx);
      const options = { path: ELSEWHERE };
      const restore = () =>
        fx.repo.restorePage(A, first, null, PLANNER, options);

      expect(await restore()).toMatchObject({
        error: { code: "PATH_EXISTS", path: PATH },
      });
      expect(snapshot(fx)).toEqual(before);

      fx.commit({});
      must(await restore());
      expect(read(fx, ELSEWHERE)).toBe(pageA("1"));
    },
  );

  it.each([
    ["an existing page", false],
    ["a page deleted by hand", true],
  ])(
    "notices a header broken while waiting for the lock: %s",
    async (_name, isDeleted) => {
      const fx = await setup();
      const first = fx.commit({ [PATH]: pageA("1") });
      fx.commit({ [PATH]: pageA("2") });
      if (isDeleted) {
        fx.write({ [PATH]: null });
      }
      const lock = must(await acquireRepoLock(fx.repo.gitCommonDir));
      const pending = fx.repo.restorePage(
        A,
        first,
        isDeleted ? null : versionOf(pageA("2")),
        PLANNER,
        isDeleted ? { path: ELSEWHERE } : {},
      );
      // Long enough to have read the history. If it isn't, the test still holds.
      await sleep(500);
      fx.write({ [PATH]: "broken" });
      const before = snapshot(fx);
      lock.release();

      expect(await pending).toMatchObject({
        error: { code: "PAGE_ERROR", path: PATH },
      });
      expect(snapshot(fx)).toEqual(before);
      expect(read(fx, PATH)).toBe("broken");
    },
  );
});
