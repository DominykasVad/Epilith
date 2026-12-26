import { openRepo } from "../../../../src/engine/repo/index.js";

const [repoDir, gitConfigGlobal, pageId, newBody] = process.argv.slice(2);
if (
  repoDir === undefined ||
  gitConfigGlobal === undefined ||
  pageId === undefined ||
  newBody === undefined
) {
  process.stderr.write("Missing arguments\n");
  process.exit(2);
}

const opened = await openRepo(repoDir, {
  gitEnv: {
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_CONFIG_SYSTEM: "/dev/null",
    EPILITH_CRASH_TARGET_PID: String(process.pid),
  },
});
if (!opened.ok) {
  process.stderr.write(`openRepo failed: ${opened.error.message}\n`);
  process.exit(1);
}

const read = await opened.value.readPage(pageId);
if (!read.ok) {
  process.stderr.write(`readPage failed: ${read.error.message}\n`);
  process.exit(1);
}

await opened.value.changePage(
  pageId,
  read.value.version,
  { body: newBody },
  { kind: "named", name: "claude/crasher" },
);

process.exit(0);
