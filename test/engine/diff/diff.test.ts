import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DiffLine,
  diffTexts,
  type TextDiff,
} from "../../../src/engine/diff/index.js";
import { MAX_FILE_BYTES } from "../../../src/engine/page/index.js";

let base: string;
let temp: string;
let gitConfig: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "epilith-diff-test-"));
  temp = join(base, "tmp");
  mkdirSync(temp);
  gitConfig = join(base, "gitconfig");
  writeFileSync(gitConfig, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  // diffTexts puts its folder here, so leftovers are easy to see.
  vi.stubEnv("TMPDIR", temp);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

async function diff(from: string, to: string): Promise<TextDiff> {
  const result = await diffTexts(Buffer.from(from), Buffer.from(to));
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function numbered(count: number, changes: Record<number, string> = {}): string {
  let text = "";
  for (let n = 1; n <= count; n += 1) {
    text += `${changes[n] ?? `line ${n}`}\n`;
  }
  return text;
}

function changed(result: TextDiff): DiffLine[] {
  return result.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.kind !== "same");
}

/** Splits after every "\n", so joining the parts gives the text back. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function applyDiff(from: string, result: TextDiff): string {
  const source = splitLines(from);
  const out: string[] = [];
  let position = 0;
  for (const hunk of result.hunks) {
    // git counts a side without lines from the line before it.
    const start = hunk.fromLines === 0 ? hunk.fromStart : hunk.fromStart - 1;
    out.push(...source.slice(position, start));
    position = start;
    expect(out.length).toBe(
      hunk.toLines === 0 ? hunk.toStart : hunk.toStart - 1,
    );
    for (const line of hunk.lines) {
      const full = line.noLineBreak ? line.text : `${line.text}\n`;
      if (line.kind !== "added") {
        expect(source[position]).toBe(full);
        position += 1;
      }
      if (line.kind !== "removed") {
        out.push(full);
      }
    }
    expect(position - start).toBe(hunk.fromLines);
  }
  out.push(...source.slice(position));
  return out.join("");
}

/** Puts a shell script named git first on PATH. */
function useFakeGit(script: string): void {
  const bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "git"), 0o755);
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
}

describe("diffTexts", () => {
  it("reports an added, a removed and a changed line with context", async () => {
    const added = await diff("a\nb\n", "a\nnew\nb\n");
    expect(added).toEqual({
      added: 1,
      removed: 0,
      hunks: [
        {
          fromStart: 1,
          fromLines: 2,
          toStart: 1,
          toLines: 3,
          lines: [
            { kind: "same", text: "a" },
            { kind: "added", text: "new" },
            { kind: "same", text: "b" },
          ],
        },
      ],
    });

    const removed = await diff("a\nold\nb\n", "a\nb\n");
    expect([removed.added, removed.removed]).toEqual([0, 1]);
    expect(changed(removed)).toEqual([{ kind: "removed", text: "old" }]);

    const both = await diff(numbered(20), numbered(20, { 10: "new" }));
    expect([both.added, both.removed]).toEqual([1, 1]);
    expect(both.hunks).toHaveLength(1);
    expect(both.hunks[0]).toMatchObject({
      fromStart: 7,
      fromLines: 7,
      toStart: 7,
      toLines: 7,
    });
  });

  it("reports changes at the start and at the end", async () => {
    const start = await diff(numbered(20), numbered(20, { 1: "new" }));
    expect(start.hunks).toHaveLength(1);
    expect(start.hunks[0]).toMatchObject({ fromStart: 1, fromLines: 4 });

    const end = await diff(numbered(20), numbered(20, { 20: "new" }));
    expect(end.hunks).toHaveLength(1);
    expect(end.hunks[0]).toMatchObject({ fromStart: 17, fromLines: 4 });
  });

  it("splits distant changes into two hunks and keeps close ones in one", async () => {
    const far = await diff(numbered(40), numbered(40, { 5: "x", 30: "y" }));
    expect(far.hunks).toHaveLength(2);
    const close = await diff(numbered(40), numbered(40, { 5: "x", 9: "y" }));
    expect(close.hunks).toHaveLength(1);
  });

  it("compares empty text with text in both directions", async () => {
    const filled = await diff("", "a\nb\n");
    expect(filled).toMatchObject({ added: 2, removed: 0 });
    expect(filled.hunks[0]).toMatchObject({ fromStart: 0, fromLines: 0 });

    const emptied = await diff("a\nb\n", "");
    expect(emptied).toMatchObject({ added: 0, removed: 2 });
    expect(emptied.hunks[0]).toMatchObject({ toStart: 0, toLines: 0 });
  });

  it("returns no hunks for identical texts without starting git", async () => {
    vi.stubEnv("PATH", join(base, "nothing-here"));
    expect(await diff("a\n", "a\n")).toEqual({
      added: 0,
      removed: 0,
      hunks: [],
    });
  });

  it("marks a missing line break on one side and on both", async () => {
    expect(changed(await diff("a\nb\n", "a\nb"))).toEqual([
      { kind: "removed", text: "b" },
      { kind: "added", text: "b", noLineBreak: true },
    ]);
    expect(changed(await diff("a\nb", "a\nb\n"))).toEqual([
      { kind: "removed", text: "b", noLineBreak: true },
      { kind: "added", text: "b" },
    ]);
    expect(changed(await diff("a\nb", "a\nc"))).toEqual([
      { kind: "removed", text: "b", noLineBreak: true },
      { kind: "added", text: "c", noLineBreak: true },
    ]);
    const context = await diff("a\nb", "x\nb");
    expect(context.hunks[0]?.lines.at(-1)).toEqual({
      kind: "same",
      text: "b",
      noLineBreak: true,
    });
  });

  it("shows a change from CRLF to LF", async () => {
    expect(changed(await diff("a\r\n", "a\n"))).toEqual([
      { kind: "removed", text: "a\r" },
      { kind: "added", text: "a" },
    ]);
  });

  it("is not confused by text that looks like diff output", async () => {
    const tricky = [
      "@@ -1 +1 @@",
      "--- a",
      "+++ b",
      "-- a",
      "++ b",
      "\\ No newline at end of file",
      "diff --git a/a b/b",
      "",
    ];
    const from = `${tricky.join("\n")}\nend\n`;
    const to = `${[...tricky].reverse().join("\n")}\nend\n`;
    expect(applyDiff(from, await diff(from, to))).toBe(to);

    const all = await diff("", from);
    expect(all.hunks).toHaveLength(1);
    expect(changed(all).map((line) => line.text)).toEqual([...tricky, "end"]);
  });

  it("keeps Lithuanian letters, emoji, a BOM and NUL", async () => {
    const result = await diff(
      "\uFEFFąčęėįšųūž\nend\n",
      "\uFEFFĄČĘĖĮŠŲŪŽ 🦊👩‍💻\nnul \0 here\nend\n",
    );
    expect(changed(result)).toEqual([
      { kind: "removed", text: "\uFEFFąčęėįšųūž" },
      { kind: "added", text: "\uFEFFĄČĘĖĮŠŲŪŽ 🦊👩‍💻" },
      { kind: "added", text: "nul \0 here" },
    ]);
  });

  it("gives hunks that turn from into to for 200 random pairs", async () => {
    // mulberry32 with a fixed seed, so a failure can be repeated.
    let state = 20261227;
    const random = (limit: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % limit;
    };
    const words = [
      "",
      "a",
      "b",
      "ž",
      "🦊",
      "@@ -1 +1 @@",
      "--- a",
      "\\ No",
      " ",
    ];
    const line = (): string =>
      `${words[random(words.length)]}${random(5) === 0 ? "\r" : ""}\n`;

    const pairs = Array.from({ length: 200 }, () => {
      const source = Array.from({ length: random(40) }, line);
      const target = source.flatMap((old) => {
        const roll = random(12);
        return roll === 0
          ? []
          : roll === 1
            ? [line()]
            : roll === 2
              ? [old, line()]
              : [old];
      });
      const finish = (lines: string[]): string => {
        const text = lines.join("");
        return random(3) === 0 ? text.replace(/\n$/, "") : text;
      };
      return [finish(source), finish(target)] as const;
    });

    for (let i = 0; i < pairs.length; i += 8) {
      await Promise.all(
        pairs.slice(i, i + 8).map(async ([from, to]) => {
          const result = await diff(from, to);
          expect(applyDiff(from, result)).toBe(to);
          const lines = changed(result);
          expect(result.added).toBe(
            lines.filter((l) => l.kind === "added").length,
          );
          expect(result.removed).toBe(
            lines.filter((l) => l.kind === "removed").length,
          );
        }),
      );
    }
  }, 60_000);
});

describe("diffTexts and the user's git settings", () => {
  // Each setting below has something to change here if it gets through: changes
  // 8 lines apart, an empty context line, CRLF and "$Id$", then an inserted
  // section that can slide by one line, then lines that patience and myers
  // match differently.
  const from = `${numbered(20, { 3: "", 4: "crlf\r", 6: "$Id: x$" })}\n# x\n  one\n${numbered(9)}a\nb\nc\na\nb\nb\na\nunique\nz\n`;
  const to = `${numbered(20, { 3: "", 4: "crlf\r", 5: "x", 6: "$Id: x$", 13: "y" })}\n# x\n  two\n\n# x\n  one\n${numbered(9)}unique\nc\nb\na\nb\na\nc\nz\n`;

  const attributes = (rule: string): string => {
    const file = join(base, "attributes");
    writeFileSync(file, `${rule}\n`);
    return file;
  };
  const program = (): string => {
    const file = join(base, "program");
    writeFileSync(file, "#!/bin/sh\necho replaced\n");
    chmodSync(file, 0o755);
    return file;
  };

  const cases: [string, () => Record<string, string>][] = [
    ["diff.external", () => ({ "diff.external": program() })],
    ["diff.noprefix", () => ({ "diff.noprefix": "true" })],
    ["diff.context", () => ({ "diff.context": "0" })],
    ["diff.interHunkContext", () => ({ "diff.interHunkContext": "20" })],
    ["diff.algorithm", () => ({ "diff.algorithm": "patience" })],
    ["diff.indentHeuristic", () => ({ "diff.indentHeuristic": "false" })],
    ["core.autocrlf", () => ({ "core.autocrlf": "true" })],
    ["diff.wsErrorHighlight", () => ({ "diff.wsErrorHighlight": "all" })],
    ["color.ui", () => ({ "color.ui": "always" })],
    ["diff.suppressBlankEmpty", () => ({ "diff.suppressBlankEmpty": "true" })],
    ["diff.orderFile", () => ({ "diff.orderFile": join(base, "missing") })],
    ["core.bigFileThreshold", () => ({ "core.bigFileThreshold": "1" })],
    [
      "attributes: binary",
      () => ({ "core.attributesFile": attributes("* binary") }),
    ],
    [
      "attributes: text",
      () => ({ "core.attributesFile": attributes("* text") }),
    ],
    [
      "attributes: ident",
      () => ({ "core.attributesFile": attributes("* ident") }),
    ],
    [
      "attributes: filter",
      () => ({
        "core.attributesFile": attributes("* filter=own"),
        "filter.own.clean": program(),
      }),
    ],
    [
      "attributes: diff driver",
      () => ({
        "core.attributesFile": attributes("* diff=own"),
        "diff.own.textconv": program(),
        "diff.own.algorithm": "myers",
      }),
    ],
  ];

  it.each(cases)("gives the same result with %s", async (_name, settings) => {
    const plain = await diff(from, to);
    for (const [key, value] of Object.entries(settings())) {
      execFileSync("git", ["config", "--file", gitConfig, key, value]);
    }
    expect(await diff(from, to)).toEqual(plain);
  });

  it("gives the same result with GIT_DIFF_OPTS and GIT_EXTERNAL_DIFF", async () => {
    const plain = await diff(from, to);
    vi.stubEnv("GIT_DIFF_OPTS", "-u0");
    vi.stubEnv("GIT_EXTERNAL_DIFF", program());
    expect(await diff(from, to)).toEqual(plain);
  });

  it("ignores a repository around the temporary folder", async () => {
    const plain = await diff(from, to);
    execFileSync("git", ["init", "--quiet", temp]);
    writeFileSync(join(temp, ".git", "info", "attributes"), "* text\n");
    expect(await diff(from, to)).toEqual(plain);
  });
});

describe("diffTexts errors and temporary folder", () => {
  const small = Buffer.from("a\n");
  const other = Buffer.from("b\n");

  it("refuses a side that is too large and says which", async () => {
    const large = Buffer.alloc(MAX_FILE_BYTES + 1, "a");
    expect(await diffTexts(large, small)).toMatchObject({
      ok: false,
      error: { code: "TEXT_TOO_LARGE", side: "from" },
    });
    expect(await diffTexts(small, large)).toMatchObject({
      ok: false,
      error: { code: "TEXT_TOO_LARGE", side: "to" },
    });
  });

  it("refuses a side that is not UTF-8 and says which", async () => {
    const broken = Buffer.from([0x61, 0xff, 0x0a]);
    expect(await diffTexts(broken, small)).toMatchObject({
      ok: false,
      error: { code: "INVALID_UTF8", side: "from" },
    });
    expect(await diffTexts(small, broken)).toMatchObject({
      ok: false,
      error: { code: "INVALID_UTF8", side: "to" },
    });
  });

  it("uses a private folder and removes it after success", async () => {
    const log = join(base, "modes");
    useFakeGit(
      `ls -ld . a b > '${log}'\nprintf '@@ -1 +1 @@\\n-a\\n+b\\n'\nexit 1`,
    );
    expect((await diffTexts(small, other)).ok).toBe(true);
    const modes = readFileSync(log, "utf8")
      .trimEnd()
      .split("\n")
      .map((row) => row.slice(0, 10));
    expect(modes.sort()).toEqual(["-rw-------", "-rw-------", "drwx------"]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it("reports a failing git and removes the folder", async () => {
    useFakeGit("echo 'fatal: broken' >&2\nexit 128");
    const result = await diffTexts(small, other);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "GIT_DIFF_FAILED" },
    });
    expect(!result.ok && result.error.message).toContain("fatal: broken");
    expect(readdirSync(temp)).toEqual([]);
  });

  it.each([
    ["no output although the texts differ", "exit 0"],
    [
      "a hunk shorter than its counts",
      "printf '@@ -1,2 +1 @@\\n-a\\n+b\\n'; exit 1",
    ],
    [
      "rows after the counts are used up",
      "printf '@@ -1 +1 @@\\n-a\\n+b\\n+c\\n'; exit 1",
    ],
  ])("refuses %s", async (_name, script) => {
    useFakeGit(script);
    expect(await diffTexts(small, other)).toMatchObject({
      ok: false,
      error: { code: "GIT_DIFF_FAILED" },
    });
  });

  it("reports a missing git and removes the folder", async () => {
    vi.stubEnv("PATH", join(base, "nothing-here"));
    expect(await diffTexts(small, other)).toMatchObject({
      ok: false,
      error: { code: "GIT_NOT_FOUND" },
    });
    expect(readdirSync(temp)).toEqual([]);
  });

  it("reports a timeout and removes the folder", async () => {
    useFakeGit("exec sleep 10");
    expect(await diffTexts(small, other, { timeoutMs: 200 })).toMatchObject({
      ok: false,
      error: { code: "GIT_TIMEOUT" },
    });
    expect(readdirSync(temp)).toEqual([]);
  });

  it("reports a temporary folder that cannot be created", async () => {
    vi.stubEnv("TMPDIR", join(base, "missing"));
    expect(await diffTexts(small, other)).toMatchObject({
      ok: false,
      error: { code: "TEMP_FOLDER_FAILED" },
    });
  });
});
