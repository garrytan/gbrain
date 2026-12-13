---
important: regression
---

**A dry-run flag on `gbrain call` now stops the command instead of letting a write go through.**

### Fixed
- `gbrain call` refuses `--dry-run` before running any operation. Operations that support a JSON preview, such as `put_page`, still accept `"dry_run": true` in the request.
- `put_skill`, `delete_skill` and `import_skill_proposal` refuse unsupported previews before queuing a write. Use `gbrain skills check` to check a folder locally or `gbrain skills share --dry-run` to preview a team proposal.

<!-- behavior-change: put_skill_refuse_preview -->
