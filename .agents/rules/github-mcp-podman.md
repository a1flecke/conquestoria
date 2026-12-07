---
trigger: glob
globs: "**/scripts/github-mcp-podman.sh, **/docs/github-mcp-podman.md, **/.claude/hooks/block-unsafe-podman.sh, **/tests/hooks/block-unsafe-podman.test.sh"
description: "Canonical Conquestoria rules for the local GitHub MCP container run with Podman."
---

Before editing the GitHub MCP script, its docs or its guard hook, or before running Podman or the GitHub MCP server, read `.claude/rules/github-mcp-podman.md`: start and stop only through `./scripts/github-mcp-podman.sh`, stop only what you started, never handle the user's GitHub token or Gemini credentials, and keep machine-specific paths out of the repo.

Usage for people is in `docs/github-mcp-podman.md`. Run `./scripts/dev.sh verify-impact` to confirm the hook verification required for your changes.
