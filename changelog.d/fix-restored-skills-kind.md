**A brain restored from a backup saves notes in the right place again after its skills source is set up.**

### Fixed
- After a restore, a note saved without naming a source could land in the skills source, among your skills. It happened on a brain with no pages in `default`, once the skills source was set up again (#13602). A restore now keeps the settings that prevent this.
- **If you restored a brain with v0.60.882.0 or older,** run `gbrain doctor --fix --only shared_skills_sources`. It puts the settings back from the record the restore kept. `gbrain post-upgrade` and `gbrain skills personal-source --enable --yes` do the same, but on a freshly restored brain they can stop before that step.
- Notes already saved in the wrong place stay there. `gbrain doctor` shows how many there are and how to copy one (it doesn't count them on the Rust engine). To copy one from `personal-skills`, check first who can read `default`. Then read it with `gbrain get <slug> --source personal-skills` and save that text with `gbrain put <slug> --source default`. The copy doesn't have the old note's history or the links other pages make to it, so keep the old one unless you don't need those.

Reported by @DaCal90, whose test and proposed change this fix builds on.

<!-- behavior-change: restored_skills_source_kind -->
