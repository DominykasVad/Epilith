# 0003: Every writer has a name and a role

Status: Accepted. Date: 2026-12-25.

## Decision

- The name comes from the configuration of the program that starts Epilith and becomes the commit's author. Without a name, writing is refused; there is no fallback to the git user.
- Roles are planner, coder and reader. The role is fixed when the process starts. No tool can change it.
- An unclear role means coder, never planner.

## Consequences

- Names and roles keep agents on track and the history readable. They are not a security boundary: an agent with a terminal can change the files directly.
