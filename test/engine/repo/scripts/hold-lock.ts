import { createInterface } from "node:readline";
import { acquireRepoLock } from "../../../../src/engine/repo/lock.js";

const gitCommonDir = process.argv[2];
const timeoutArg = process.argv[3];
if (gitCommonDir === undefined) {
  process.stderr.write("Missing gitCommonDir argument\n");
  process.exit(2);
}

const timeoutMs = timeoutArg !== undefined ? Number(timeoutArg) : undefined;
const acquired = await acquireRepoLock(
  gitCommonDir,
  timeoutMs !== undefined ? { timeoutMs } : undefined,
);
if (!acquired.ok) {
  process.stderr.write(
    `LOCK_ERROR:${acquired.error.code}:${acquired.error.message}\n`,
  );
  process.exit(1);
}

process.stdout.write("LOCKED\n");

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "RELEASE") {
    acquired.value.release();
    process.stdout.write("RELEASED\n");
    process.exit(0);
  }
}

acquired.value.release();
process.exit(0);
