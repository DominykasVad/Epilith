import { createInterface } from "node:readline";
import { openRepo } from "../../../../src/engine/repo/index.js";

const [repoDir, gitConfigGlobal, pageId, workerName, countArg] =
  process.argv.slice(2);
if (
  repoDir === undefined ||
  gitConfigGlobal === undefined ||
  pageId === undefined ||
  workerName === undefined ||
  countArg === undefined
) {
  process.stderr.write("Missing arguments\n");
  process.exit(2);
}

const count = Number(countArg);
const opened = await openRepo(repoDir, {
  gitEnv: {
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_CONFIG_SYSTEM: "/dev/null",
  },
});
if (!opened.ok) {
  process.stderr.write(`openRepo failed: ${opened.error.message}\n`);
  process.exit(1);
}
const repo = opened.value;

process.stdout.write("READY\n");
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "GO") {
    break;
  }
}
rl.close();

for (let i = 1; i <= count; i++) {
  const marker = `${workerName}-${i}`;
  while (true) {
    const read = await repo.readPage(pageId);
    if (!read.ok) {
      process.stderr.write(`readPage failed: ${read.error.message}\n`);
      process.exit(1);
    }

    const nextBody = `${read.value.page.body}${marker}\n`;
    const changed = await repo.changePage(
      pageId,
      read.value.version,
      { body: nextBody },
      { kind: "named", name: `worker/${workerName}` },
    );
    if (changed.ok) {
      break;
    }
    if (changed.error.code === "CONFLICT") {
      continue;
    }
    process.stderr.write(
      `changePage failed (${changed.error.code}): ${changed.error.message}\n`,
    );
    process.exit(1);
  }
}

process.stdout.write("DONE\n");
process.exit(0);
