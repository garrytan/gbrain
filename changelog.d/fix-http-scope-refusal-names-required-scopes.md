---
bump: patch
---

**A `gbrain serve --http` scope refusal now names every scope the tool needs, so the printed rescope grants the missing one.**

### Fixed

- Over `gbrain serve --http`, a tool that needs an extra scope (`join_brain`, `leave_brain` and `sync_brain_skills` need `skills_member_self`; the skill editing tools need `skill_editor` or `skill_publisher`) is now refused with every scope it needs. Before, a `read,write` connection calling `join_brain` was told it lacked `read`, and the printed fix rescoped it to `read,write`, the scopes it already held, so running it changed nothing. The refusal and its fix now name the missing scope, as the other HTTP transport already did. Contributed by @Barack-zero-to-one.

<!-- behavior-change: http_scope_refusal_required_scopes -->
