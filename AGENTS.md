# AGENTS.md

Rules for any coding agent working in this repository. Your ticket says *what*
to do, this file says *how*, and `doc/design/decisions/` says what is settled.
If they conflict, stop and ask.

## Project

**Epilith** keeps a project's documents, and later its tickets, as Markdown
files in a separate private git repo (the *planning repo*). This repository is
the software: engine, CLI, MCP server.

- GitHub repo: `DominykasVad/epilith`. PRs target its `main`.
- No licence is chosen yet. Don't add one, and don't copy code from other
  projects.

## Tickets

Tasks live as tickets on a private Epiq board, reached through the `epiq` MCP
tools. You are given one ticket's reference (like `DHRG3C6`); its description
is your brief. If you were given no ticket, or the `epiq` tools are missing,
stop and ask.

- The board's folder is the path printed by `git config epilith.planning`, run
  in this repository. Pass it as `repoRoot` in every Epiq call.
- The board is private. Never write its path, or anything from it that isn't
  part of your change, into code, a commit or a PR. Security problems you find
  go in a comment on your ticket, never in the PR.
- Epiq doesn't sync by itself: call `epiq_sync` before reading and after
  writing.
- Read the comments as well as the description. A later comment by
  `DominykasVad` or `claude/planner` wins over the description.
- Start: assign yourself (`self: true`), move the ticket to "In progress",
  sync.
- Question, or something can't be done as written: add a comment, sync, and
  stop until it is answered.
- Every commit body has the line `Epiq-Ref: <reference>`. Check that it is
  still there after a rebase.
- PR open, or review fixes pushed: add a comment that starts with "Solution:",
  with the PR link and two or three lines, and any deviation from the brief.
  Move the ticket to "Review" and sync. No logs, no tables; the full report
  goes in the PR description.
- Work only with your own ticket. Don't open, create or close others, change a
  description, or move anything to "Done". Never edit Epiq's files by hand.

## Layout

```
src/
  engine/   all logic; knows nothing about CLI or MCP
  cli/      reads arguments, calls the engine, prints
  mcp/      MCP server over stdio, calls the engine
test/
doc/design/ settled decisions
```

`cli` and `mcp` import from `engine`, never from each other. `engine` imports
from neither. Folders are created by the ticket that needs them.

## Toolchain

- TypeScript with `strict`, ES modules, Node 26 (`engines.node`, `.nvmrc`).
- **pnpm only**, never npm or yarn. `pnpm-lock.yaml` is committed.
- Biome for lint and format, Vitest for tests.
- A new dependency is a decision: use it only if the ticket names it.

| Task | Command |
|---|---|
| Install | `pnpm install` |
| Lint and format check | `pnpm check` |
| Format | `pnpm format` |
| Types | `pnpm typecheck` |
| Tests | `pnpm test` |
| Build | `pnpm build` |

The first ticket creates these scripts.

## Definition of done

1. Check, typecheck, tests and build pass, locally and in CI.
2. New behaviour has tests. Never delete, skip or weaken a test to pass; if a
   test is wrong, say so in the PR.
3. Every commit passes on its own. Before the first push, run the checks over
   every commit (`git rebase --exec "<checks>" main`). Until then a failing
   commit is fixed in place; after the push, only new commits, never amended
   or force-pushed.
4. The PR description says what changed, what you verified and how, and what
   you did not verify.

CI is split by area (draft PRs are skipped until marked ready for review):
`ci-general.yml` runs on every PR and push to `main` (workflows, whitespace,
5 MiB limit, secrets, offline Markdown links), and `ci-engine.yml` runs when
`src/`, `test/`, or package/toolchain config changes (engine, CLI and MCP).

## Hard rules

### Scope
- One ticket = one branch = one PR. Never commit to `main`; the owner merges.
- Push once, when the branch is ready for review, and open the PR then.
- Do only what the ticket asks. No drive-by refactors.
- A decision neither the ticket nor `doc/design/` covers (dependency, file
  format, security trade-off) means stop and ask.
- Never bypass commit signing or hooks; if signing fails, wait for the owner.
- Notes and experiments go in `scratch/` (git-ignored).

### Data
- The planning repo is the truth; the database is a rebuildable index.
- Never lose the user's text. A failed save leaves the old file as it was.
- Commit only the files that were changed, never everything in the folder.
- Never change a part of a file nobody asked to change, including header
  fields the engine doesn't know.
- Tests use temporary folders and repos. Never touch a real planning repo,
  the user's git configuration or home folder.

### Security
- Run git with argument lists, never through a shell.
- Page content and headers are untrusted input: size limits, no evaluation.
- Paths from callers must stay inside the planning repo, symlinks included.
- No network except git's own.
- No page text, secrets or tokens in logs.

### Style
- Comments say why, not what.
- Errors are for people: what happened, and what to do.
- Commits: `<area>: <imperative summary>`, area one of `engine`, `cli`, `mcp`,
  `ci`, `doc`. The body says why.
