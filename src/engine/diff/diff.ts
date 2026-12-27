import { isUtf8 } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitStderrText, runGit } from "../git/index.js";
import { MAX_FILE_BYTES } from "../page/index.js";
import { parseUnifiedDiff } from "./parse.js";
import {
  type DiffOptions,
  type DiffResult,
  type DiffSide,
  diffErr,
  type TextDiff,
} from "./types.js";

// The user's git settings must not change the result. Each option here either
// belongs to the comparison itself or switches off a setting that does.
const DIFF_ARGS = [
  "-c",
  "core.autocrlf=false",
  // Attributes can convert line endings, run filters or pick a diff driver.
  "-c",
  "core.attributesFile=/dev/null",
  // Would drop the leading space of empty context lines.
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--no-index",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--text",
  "-U3",
  "--inter-hunk-context=0",
  "--diff-algorithm=histogram",
  "--indent-heuristic",
  "-O/dev/null",
  "--",
  "a",
  "b",
] as const;

/** Compares two texts line by line, with 3 lines of context around changes. */
export async function diffTexts(
  from: Uint8Array,
  to: Uint8Array,
  options: DiffOptions = {},
): Promise<DiffResult<TextDiff>> {
  const refused = checkText(from, "from") ?? checkText(to, "to");
  if (refused !== null) {
    return refused;
  }
  if (Buffer.compare(from, to) === 0) {
    return { ok: true, value: { added: 0, removed: 0, hunks: [] } };
  }

  let folder: string;
  try {
    // mkdtemp creates the folder with mode 0700.
    folder = await mkdtemp(join(tmpdir(), "epilith-diff-"));
  } catch (error) {
    return tempFolderErr("create a temporary folder", error);
  }

  let result: DiffResult<TextDiff>;
  try {
    await writeFile(join(folder, "a"), from, { mode: 0o600 });
    await writeFile(join(folder, "b"), to, { mode: 0o600 });
    result = await runDiff(folder, options);
  } catch (error) {
    result = tempFolderErr("write to a temporary folder", error);
  }

  try {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // Page text can be private, so a leftover copy must not go unnoticed.
    return tempFolderErr(`remove the temporary folder ${folder}`, error);
  }
  return result;
}

function checkText(
  bytes: Uint8Array,
  side: DiffSide,
): DiffResult<never> | null {
  if (bytes.byteLength > MAX_FILE_BYTES) {
    return diffErr(
      "TEXT_TOO_LARGE",
      `The "${side}" text is ${bytes.byteLength} bytes, which exceeds the ${MAX_FILE_BYTES}-byte (2 MiB) limit. Compare smaller texts.`,
      side,
    );
  }
  if (!isUtf8(bytes)) {
    return diffErr(
      "INVALID_UTF8",
      `The "${side}" text is not valid UTF-8. Save it as UTF-8 and try again.`,
      side,
    );
  }
  return null;
}

async function runDiff(
  folder: string,
  options: DiffOptions,
): Promise<DiffResult<TextDiff>> {
  const run = await runGit(DIFF_ARGS, {
    cwd: folder,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    env: {
      // These have no argument: GIT_DIFF_OPTS even overrides -U3.
      GIT_DIFF_OPTS: undefined,
      GIT_ATTR_NOSYSTEM: "1",
      // The temporary folder may lie inside a repo with its own attributes.
      GIT_CEILING_DIRECTORIES: dirname(folder),
    },
  });
  if (!run.ok) {
    return run;
  }

  const { value } = run;
  if (value.timedOut) {
    return diffErr(
      "GIT_TIMEOUT",
      "Git took too long to compare the texts and was stopped. Try again, or compare smaller texts.",
    );
  }
  if (value.exitCode !== 0 && value.exitCode !== 1) {
    const detail = gitStderrText(value) || "git gave no reason";
    return diffErr(
      "GIT_DIFF_FAILED",
      `Git could not compare the texts: ${detail}. Check that git works in a terminal and try again.`,
    );
  }

  // Only texts that differ get here, so "no hunks" is as wrong as bad output.
  const diff = parseUnifiedDiff(value.stdout.toString("utf8"));
  if (diff === null) {
    return diffErr(
      "GIT_DIFF_FAILED",
      "Git's comparison could not be read. Check that `git --version` is a current release and try again.",
    );
  }
  return { ok: true, value: diff };
}

function tempFolderErr(action: string, error: unknown): DiffResult<never> {
  const detail = error instanceof Error ? error.message : String(error);
  return diffErr(
    "TEMP_FOLDER_FAILED",
    `Could not ${action}: ${detail}. Check the free space and permissions of the system's temporary folder.`,
  );
}
