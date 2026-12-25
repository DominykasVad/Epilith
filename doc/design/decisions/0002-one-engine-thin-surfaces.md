# 0002: One engine, thin surfaces

Status: Accepted. Date: 2026-12-25.

## Decision

- All logic is in the engine. CLI, MCP server and the later app only call it.
- CLI and app offer the same features, except for working with several projects at once, which is the app's.
- The MCP server offers what agents need, limited by role.
- Everything is local. No background service, no open port, no account. The network is used by git alone.

## Consequences

- The engine lists its operations. A test fails when one has no CLI command.
- No surface may depend on another one running.
