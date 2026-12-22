---
kind: fix
---
Remote put_page and put_pages refusals for timeline_rows_would_be_removed now require explicit user confirmation (consent destructive and next ask_user with a concrete user_message) before retrying with drop_timeline enabled, and include the pinned expected_revision across both admission and preparation-time refusals so agents cannot auto-run a destructive retry that deletes stored timeline rows.
