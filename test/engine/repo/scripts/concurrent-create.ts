import { createInterface } from "node:readline";
import { openRepo } from "../../../../src/engine/repo/index.js";

const [repoDir, gitConfigGlobal, title, workerName] = process.argv.slice(2);
if (
  repoDir === undefined ||
  gitConfigGlobal === undefined ||
  title === undefined ||
  workerName === undefined
) {
  process.stderr.write("Missing arguments\n");
  process.exit(2);
}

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

process.stdout.write("READY\n");
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "GO") {
    break;
  }
}
rl.close();

const created = await opened.value.createPage(
  {
    type: "note",
    title,
    created: "2026-12-25",
    body: `Created by ${workerName}\n`,
  },
  { kind: "named", name: `worker/${workerName}` },
);
if (!created.ok) {
  process.stderr.write(
    `createPage failed (${created.error.code}): ${created.error.message}\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `CREATED:${JSON.stringify({ id: created.value.page.id, path: created.value.path })}\n`,
);
process.exit(0);
