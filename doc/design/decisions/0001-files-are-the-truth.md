# 0001: Files in git are the truth, SQLite is an index

Status: Accepted. Date: 2026-12-25.

## Context

Documents and tickets must stay readable without Epilith, keep their history, and be found quickly.

## Decision

- Every page is a Markdown file with a header in the planning repo. Its ID never changes; links point to IDs, not paths.
- Each save is one commit with only the changed files. History and restore come from git.
- A read returns a version. A save must name the version it is based on and is refused if the file changed meanwhile.
- SQLite holds only what can be rebuilt from files: search, links, known projects.

## Consequences

- Deleting the database loses nothing. Its format may change without migrations.
- Files may change outside Epilith (editor, git pull). The index has to notice.
- Several processes write at once, so saving needs a lock per planning repo.
