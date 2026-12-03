---
kind: fix
---
Every mutating MCP tool returned by gbrain serve now carries an explicit boolean destructiveHint annotation derived from operation metadata. Delete, purge, forget, remove, cancel, revoke, clear, and overwrite tools declare destructiveHint true while additive writes such as remember, capture, append_page, add_link, add_tag, add_timeline_entry, and log_action declare destructiveHint false instead of falling back to the MCP destructive default. Read-only tools keep readOnlyHint true and omit destructiveHint per the MCP ToolAnnotations specification.
