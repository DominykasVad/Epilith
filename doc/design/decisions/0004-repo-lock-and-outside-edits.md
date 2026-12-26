# 0004: One lock per repo through SQLite, and outside edits committed separately

Status: Accepted. Date: 2026-12-25.

## Context

Several Epilith processes—and separate git worktrees of the same planning repo—may save pages at the same time, while people also edit page files directly outside Epilith. Concurrent writes must never corrupt files or lose edits, and a person's manual changes must never appear under an agent's commit author.

## Decision

- Every write acquires an exclusive SQLite transaction (`BEGIN EXCLUSIVE` with `busy_timeout = 0` and JavaScript retry pauses) on `<git common dir>/epilith/lock.db`. One lock covers the whole repo across processes, worktrees, and concurrent calls inside one process.
- Reads take no lock.
- Before saving a page that already has uncommitted or untracked changes, Epilith commits that file on its own as the user (`change <type> <ID> outside Epilith: <title>`), then writes and commits the new change under the caller's writer identity.

## Consequences

- The operating system releases the SQLite lock automatically if a process dies, so there are no stale lock files to clean up.
- If a process crashes between writing a page and committing it, the next save picks up the uncommitted file as an outside edit without extra recovery state.
- Manual edits and Epilith saves stay separated in git history with accurate authorship.
