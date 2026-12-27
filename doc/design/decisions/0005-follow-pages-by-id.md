# 0005: Page history follows the ID, not git's rename detection

Status: Accepted. Date: 2026-12-27.

## Context

A page keeps its ID when its file is moved, renamed or rewritten. Git stores no renames. `git log --follow` guesses them from similar content, so it can lose a page that was moved and changed at once, or continue with a different page.

## Decision

- The history is read from every change under `docs/`, without rename detection. The ID in the header of each old and new blob says which page a change belongs to.
- Content without a readable header belongs to the page that was at that path, until the path is removed or gets a page with another ID.
- A page has at most one entry per commit. A merge gets one only if its result differs from all its parents.
- Nothing is cached. The index may later store the result, because it can be rebuilt from git.

## Consequences

- Moves are exact, also when the content changed in the same commit.
- Asking for one page reads the changes of all pages. The same reader serves deleted pages and the index.
- A file broken and moved by hand in separate commits shows as deleted, then as created once its header is repaired.
