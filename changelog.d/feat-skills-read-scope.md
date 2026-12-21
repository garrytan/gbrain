**Grant an agent your published skills without giving it any memory.**

### Added
- The `skills_read` scope and `skills-reader` profile open `list_skills`, `get_skill` and `get_skill_asset` and refuse every other tool.
- Skill replies carry a `content_digest` over every approved file, `SKILL.md` frontmatter included, so a client can pin exactly what it reviewed. A pin that no longer matches is refused instead of answered with another revision.
- A skill's required dependencies are checked again on every read, and a skill whose dependency the caller cannot read is refused.

<!-- behavior-change: skills_read_scope -->
