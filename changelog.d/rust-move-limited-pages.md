**A brain with pages for certain readers can move to the opt-in Rust engine, where they are private, and gets their readers back when it returns.**

### Added
- `gbrain engine move --limited-as-private` moves a brain that has pages with `readable_by`, folder rules, or members who read only pages that name them. On the Rust engine only the owner and his own agents read those pages. Without the flag the command moves nothing, and says how many pages that is about and which readers can't read them until you go back.
- `gbrain engine back` gives each of those pages its readers back and each folder its rule. Until its last step they are private in the old brain, also if it is stopped. A page that was moved to another place or got new readers stays private, and is named.

### Changed
- On the Rust engine, whatever is saved, moved or committed into a folder with a rule is private, also in a copy that `gbrain engine copy --limited-as-private` made. `visibility: world` is refused there.
- A page that names its readers in `readable_by` is private on the Rust engine, because it can't let in only those.

Brains on Postgres and PGLite read and save as before.
