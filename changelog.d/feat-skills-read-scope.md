**Grant an agent your published skills without giving it any memory. Off until you turn it on.**

### Added
- `mcp.skills_only_access` decides whether connections granted only `skills_read` see anything. It is off on new and upgraded brains; `gbrain config set mcp.skills_only_access true` turns it on, and `false` hides every skill from them on the next request.
- The `skills_read` scope and `skills-reader` profile open `list_skills`, `get_skill` and `get_skill_asset` and refuse every other tool.
- Skill replies carry a `content_digest` over every approved file, `SKILL.md` frontmatter included, so a client can pin exactly what it reviewed. A `skills_read` pin to anything but the current revision is refused, so publishing a fix over a skill withdraws the old one from connected workers.
- A skill's required dependencies, and theirs in turn, are checked again on every listing and read. A skill whose dependency the caller cannot use is listed as not usable and refused, and the reply names the blocking dependency when the caller can list it.

<!-- behavior-change: skills_read_scope -->
