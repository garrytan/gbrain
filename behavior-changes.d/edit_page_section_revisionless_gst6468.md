---
kind: add
---
edit_page now lets callers omit expected_revision when targeting a single inline Markdown page section with section.mode set to append or prepend and no section.occurrence. MCP callers omitting expected_revision must supply a client request_id UUID (the CLI generates one when omitted) and must pass an explicit source_id when the caller can reach multiple writable or federated sources. Concurrent writes share an isolated durable 5-attempt conflict reprepare cap with jittered backoff before returning revision_conflict; edits, section.mode replace, section.occurrence, and segmented pages over 1 MiB continue to require expected_revision.
