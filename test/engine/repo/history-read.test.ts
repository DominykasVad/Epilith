import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { buildGitEnv } from "../../../src/engine/git/index.js";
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

const pageA = (body: string) =>
  samplePageText({ id: A, title: "Page A", body });
const pageB = (body: string) =>
  samplePageText({ id: B, title: "Page B", body });

describe("readPageVersion", () => {
  it("reads the page as it was after a commit", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1 ąčę") });
    const second = fx.commit({ "docs/a.md": null, "docs/b.md": pageA("2") });
    const deletion = fx.commit({ "docs/b.md": null });

    const read = must(await fx.repo.readPageVersion(A, first));
    expect(read).toMatchObject({
      readable: true,
      text: pageA("1 ąčę"),
      path: "docs/a.md",
      version: pageVersion(Buffer.from(pageA("1 ąčę"))),
      page: { id: A, title: "Page A", body: "1 ąčę" },
    });
    expect(must(await fx.repo.readPageVersion(A, second)).path).toBe(
      "docs/b.md",
    );
    const refused = await fx.repo.readPageVersion(A, deletion);
    expect(refused).toMatchObject({
      error: { code: "VERSION_DELETED", previousCommit: second },
    });
    expect(!refused.ok && refused.error.message).toContain(second);
  });

  it("refuses anything but a full hash from the page's own history", async () => {
    const fx = await setup();
    const first = fx.commit({ "docs/a.md": pageA("1") });
    const other = fx.commit({ "docs/b.md": pageB("1") });
    for (const commit of [
      "HEAD",
      "main",
      "--all",
      "",
      first.slice(0, 12),
      `${first}\n`,
      `${first}^`,
    ]) {
      expect(await fx.repo.readPageVersion(A, commit)).toMatchObject({
        error: { code: "INVALID_INPUT" },
      });
    }
    for (const commit of [other, "0".repeat(40), "0".repeat(64)]) {
      expect(await fx.repo.readPageVersion(A, commit)).toMatchObject({
        error: { code: "VERSION_NOT_FOUND" },
      });
    }
  });

  it("never reads a file over the size limit", async () => {
    const fx = await setup();
    fx.commit({ "docs/a.md": pageA("1") });
    const big = fx.commit({ "docs/a.md": pageA("x".repeat(2 * 1024 * 1024)) });
    expect((await fx.history(A)).versions[0]).toMatchObject({
      kind: "changed",
      readable: false,
      version: null,
    });
    expect(await fx.repo.readPageVersion(A, big)).toMatchObject({
      error: { code: "FILE_TOO_LARGE" },
    });
  });
});

describe("a large history", () => {
  it("is right for 2,000 commits over 200 pages", async () => {
    const fx = await setup();
    const pages = 200;
    const rounds = 10;
    const idOf = (n: number) => `PAGE${String(n).padStart(3, "0")}`;
    const stream: string[] = [];
    for (let i = 0; i < pages * rounds; i++) {
      const n = i % pages;
      const round = Math.floor(i / pages);
      const text = samplePageText({ id: idOf(n), body: `Round ${round}.\n` });
      const message = `round ${round}`;
      stream.push(
        "commit refs/heads/main",
        `committer Owner <owner@example.com> ${1_700_000_000 + i} +0000`,
        `data ${Buffer.byteLength(message)}`,
        message,
        ...(i === 0 ? ["from refs/heads/main^0"] : []),
        // Every page moves once, in round 5, while its content changes.
        ...(round === 5 ? [`D docs/${n}.md`] : []),
        `M 100644 inline docs/${round < 5 ? "" : "moved/"}${n}.md`,
        `data ${Buffer.byteLength(text)}`,
        text,
      );
    }
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: fx.repoDir,
      // Drops GIT_DIR, which hooks and `git rebase --exec` set: with it, this
      // would write into the repository the tests are run from.
      env: buildGitEnv(process.env, fx.gitEnv),
      input: `${stream.join("\n")}\n`,
    });
    fx.git(["reset", "-q", "--hard"]);

    for (const n of [0, 137, 199]) {
      const { versions, complete, uncommitted } = await fx.history(idOf(n));
      expect(complete).toBe(true);
      expect(uncommitted).toBeUndefined();
      expect(versions.map((v) => [v.kind, v.subject])).toEqual(
        Array.from({ length: rounds }, (_, i) => rounds - 1 - i).map((r) => [
          r === 0 ? "created" : r === 5 ? "moved" : "changed",
          `round ${r}`,
        ]),
      );
    }
  }, 60_000);
});
