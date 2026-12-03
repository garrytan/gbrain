---
kind: fix
---
Every mutating MCP tool returned by gbrain serve now carries an explicit boolean destructiveHint annotation derived from operation metadata. Delete, purge, forget, remove, cancel, revoke, clear, overwrite, and mixed-mode tools declare destructiveHint true while strictly additive and restorative writes such as append_page, add_tag, add_timeline_entry, restore_page, takes_add, memory_write, and policy_reserve declare destructiveHint false instead of falling back to the MCP destructive default. Read-only tools keep readOnlyHint true and omit destructiveHint per the MCP ToolAnnotations specification.
