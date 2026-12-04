---
kind: fix
---
gbrain setup claude-code and gbrain setup codex now check whether the claude or codex CLI binary is installed on PATH or in standard user install locations (~/.local/bin, ~/.claude/local, ~/.bun/bin) before reporting completion. When the binary is absent, setup still creates the brain and writes the MCP, hook, and instruction files, prints a Harness status line saying the binary was not found, points Next at installing the harness first, and no longer claims the harness is wired so memory works now in first-run notices. JSON output includes a harness_binary object with binary, found, path, and source.
