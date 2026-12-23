---
bump: patch
---

**`gbrain bootstrap render` now fills in a workspace made with "Use this template" on GitHub.**

### Fixed
- In such a workspace every file exists already, with placeholders such as `{{AGENT_NAME}}`. Render kept them all, marked the workspace as ready and exited 0, while `gbrain bootstrap verify` failed and told you to run render again. It now writes your answers into each file that still has a placeholder from the interview, and keeps the earlier version in `.gbrain-bootstrap-backups/` (#13615).
- If you had already edited one of these files, your lines stay. Render fills in the rest and names each answer the file no longer has a line for.
- A workspace that an earlier version left with placeholders is fixed by running `gbrain bootstrap render` again.

Reported by @DaCal90.
