<!-- gbrain-plugin-tree-stamp: 0.60.888.0 -->
# gbrain plugin skill tree (generated — do not hand-edit)

This tree is the curated skill set for the gbrain Codex and Claude Code
plugins. Regenerate with `bun run scripts/generate-plugin-tree.ts --out plugin`;
curation lives in `skills/plugin-lanes.json` (one recorded decision per
addition/exclusion).

## MCP surface note (read once)

The plugin's MCP server runs `gbrain serve --surface full` — 238
operations. The Claude Code plugin adds `--advertise verbs`,
so its tool list starts with the everyday memory tools, the same list
`gbrain setup claude-code` gives. Any other tool loads on request with
`request_tools {"tools":["<name>"]}`. Codex does not reload its tool list, so
the Codex plugin lists every tool.
Every gbrain operation the bundled skills name is on that surface. To choose
the list yourself, set `GBRAIN_SURFACE` to `verbs`, `core`, `starter` or
`full`: the server then serves and lists exactly that surface, and new
sessions pick it up. `GBRAIN_SURFACE=full` lists every tool from the start.
Skills keep their first-class `gbrain` CLI paths for anything a narrower
surface leaves out.

## Requirements

- gbrain CLI installed: `bun install -g github:garrytan/gbrain#stable`
  (the npm package named `gbrain` is unrelated — never `npm install -g gbrain`).
- A brain: `gbrain init` (the bundled `setup` skill walks the full path).
