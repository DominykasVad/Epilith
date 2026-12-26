import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_INDEX_LOCK_TIMEOUT_MS,
  type GitResult,
  type GitRunOptions,
  type GitRunResult,
  STRIPPED_GIT_ENV_VARS,
} from "./types.js";

const INDEX_LOCK_PATTERN =
  /index\.lock['"]?:\s*File exists|Another git process seems to be running/i;

const ORPHAN_STDIO_GRACE_MS = 200;

export function buildGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };

  for (const key of STRIPPED_GIT_ENV_VARS) {
    delete env[key];
  }

  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_OPTIONAL_LOCKS = "0";

  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  return env;
}

export function isIndexLockError(stderr: Uint8Array | string): boolean {
  const text =
    typeof stderr === "string" ? stderr : Buffer.from(stderr).toString("utf8");
  return INDEX_LOCK_PATTERN.test(text);
}

export function gitStderrText(result: GitRunResult): string {
  return result.stderr.toString("utf8").trim();
}

export function runGit(
  args: readonly string[],
  options: GitRunOptions,
): Promise<GitResult<GitRunResult>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve({
      ok: false,
      error: {
        code: "GIT_SPAWN_ERROR",
        message:
          "Git command timeout must be a positive number of milliseconds.",
      },
    });
  }

  const env = buildGitEnv(process.env, options.env);
  const hasInput = options.input !== undefined;

  return new Promise<GitResult<GitRunResult>>((resolve) => {
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timeoutTimer: NodeJS.Timeout | undefined;
    let closeGraceTimer: NodeJS.Timeout | undefined;

    const cleanupTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (closeGraceTimer !== undefined) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = undefined;
      }
    };

    const finish = (result: GitResult<GitRunResult>): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", [...args], {
        cwd: options.cwd,
        env,
        shell: false,
        stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      finish({
        ok: false,
        error: {
          code: "GIT_SPAWN_ERROR",
          message: `Failed to start git: ${detail}. Check that git is installed and the folder exists.`,
        },
      });
      return;
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    if (hasInput && child.stdin !== null) {
      // Ignore EPIPE when git exits before consuming stdin (e.g. validation failure).
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      // Send SIGTERM rather than SIGKILL so git cleans up its own lock files.
      child.kill("SIGTERM");
    }, timeoutMs);

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finish({
          ok: false,
          error: {
            code: "GIT_NOT_FOUND",
            message:
              "Could not find the git executable or working directory. Ensure git is installed and on PATH.",
          },
        });
        return;
      }
      finish({
        ok: false,
        error: {
          code: "GIT_SPAWN_ERROR",
          message: `Failed to run git: ${error.message}.`,
        },
      });
    });

    child.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      if (timedOut) {
        // Guard against an orphaned child process keeping stdout/stderr pipes open after git exits.
        closeGraceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({
            ok: true,
            value: {
              exitCode,
              signal: exitSignal,
              timedOut,
              stdout: Buffer.concat(stdoutChunks),
              stderr: Buffer.concat(stderrChunks),
            },
          });
        }, ORPHAN_STDIO_GRACE_MS);
      }
    });

    child.on("close", (code, signal) => {
      finish({
        ok: true,
        value: {
          exitCode: code ?? exitCode,
          signal: signal ?? exitSignal,
          timedOut,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks),
        },
      });
    });
  });
}

export async function runGitWithIndexLockRetry(
  args: readonly string[],
  options: GitRunOptions,
  retryTimeoutMs = DEFAULT_INDEX_LOCK_TIMEOUT_MS,
): Promise<GitResult<GitRunResult>> {
  const deadline = Date.now() + retryTimeoutMs;
  let pauseMs = 30;

  while (true) {
    const result = await runGit(args, options);
    if (!result.ok) {
      return result;
    }

    const { value } = result;
    if (
      value.timedOut ||
      value.exitCode === 0 ||
      !isIndexLockError(value.stderr)
    ) {
      return result;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return {
        ok: false,
        error: {
          code: "GIT_INDEX_LOCKED",
          message:
            "Another git process is holding git's index.lock. Wait for that git command to finish and try again.",
        },
      };
    }

    await delay(Math.min(pauseMs, remainingMs));
    pauseMs = Math.min(pauseMs * 2, 150);
  }
}
