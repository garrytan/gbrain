**A brain restored from a backup saves notes in the right place again after you turn personal skills back on.**

### Fixed
- After a restore, a note saved without naming a source could land in the skills source, among your skills. It happened on a brain with no pages in `default`, once the skills source was set up again (#13602). A restore now keeps the setting that prevents this.
- **If you restored a brain with v0.60.882.0,** run `gbrain skills personal-source --enable --yes` once more, or run `gbrain config set sources.default default`. Either sends notes without a source to `default`. `gbrain doctor` tells you if the setting is missing, and `gbrain post-upgrade` puts it back once it gets past its migrations.
- Notes already saved in the wrong place stay there. `gbrain doctor` shows how many there are and how to move them. To move one from `personal-skills`, run `gbrain get <slug> --source personal-skills > note.md`, then `gbrain put <slug> --source default < note.md`. Check it with `gbrain get <slug> --source default`, and then remove the old one with `gbrain delete <slug> --source personal-skills --force`.

Reported by @DaCal90, whose test and proposed change this fix builds on.

<!-- behavior-change: restored_skills_source_kind -->
