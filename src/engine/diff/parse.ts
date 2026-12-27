import type { DiffHunk, DiffLine, DiffLineKind, TextDiff } from "./types.js";

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const KIND_BY_PREFIX: Readonly<Record<string, DiffLineKind>> = {
  " ": "same",
  "+": "added",
  "-": "removed",
};

/**
 * Reads git's unified diff of one file pair. Returns null when the output is
 * not exactly what its own line counts promise.
 */
export function parseUnifiedDiff(output: string): TextDiff | null {
  const rows = output.split("\n");
  if (rows.pop() !== "") {
    return null;
  }

  // Everything before the first hunk is git's file header, never page text.
  let next = rows.findIndex((row) => row.startsWith("@@ "));
  if (next === -1) {
    return null;
  }

  const hunks: DiffHunk[] = [];
  let added = 0;
  let removed = 0;

  while (next < rows.length) {
    const header = HUNK_HEADER.exec(rows[next] ?? "");
    if (header === null) {
      return null;
    }
    next += 1;

    const fromLines = Number(header[2] ?? 1);
    const toLines = Number(header[4] ?? 1);
    let fromLeft = fromLines;
    let toLeft = toLines;
    const lines: DiffLine[] = [];

    // Page text can look like a hunk header, so only the counts end a hunk.
    while (fromLeft > 0 || toLeft > 0) {
      const row = rows[next];
      const kind =
        row === undefined ? undefined : KIND_BY_PREFIX[row.charAt(0)];
      if (row === undefined || kind === undefined) {
        return null;
      }
      next += 1;

      if (kind !== "added") {
        fromLeft -= 1;
      }
      if (kind !== "removed") {
        toLeft -= 1;
      }
      if (fromLeft < 0 || toLeft < 0) {
        return null;
      }
      if (kind === "added") {
        added += 1;
      } else if (kind === "removed") {
        removed += 1;
      }

      // Lines of the texts always carry a prefix, so a bare backslash can only
      // be git's own "\ No newline at end of file".
      const text = row.slice(1);
      if (rows[next]?.startsWith("\\")) {
        next += 1;
        lines.push({ kind, text, noLineBreak: true });
      } else {
        lines.push({ kind, text });
      }
    }

    hunks.push({
      fromStart: Number(header[1]),
      fromLines,
      toStart: Number(header[3]),
      toLines,
      lines,
    });
  }

  return { added, removed, hunks };
}
