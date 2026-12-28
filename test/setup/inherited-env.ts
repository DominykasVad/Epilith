import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// Started by clean-git-env.test.ts in a separate Vitest process.
it("runs git in its own folder with the inherited environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "epilith-inherited-env-"));
  // No `env` here: inheriting it is the point. The settings keep the
  // developer's identity, signing and hooks out of the commit.
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        ...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
        ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  try {
    git("init");
    git("commit", "--allow-empty", "-m", "in the temporary folder");

    expect(existsSync(join(dir, ".git"))).toBe(true);
    expect(git("log", "--format=%s").trim()).toBe("in the temporary folder");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
