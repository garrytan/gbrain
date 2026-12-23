**The nightly dream run leaves the text you edited on a concept page alone.**

<!-- behavior-change: dream_keeps_edited_concepts_13355 -->

### Added
- `gbrain dream --phase synthesize_concepts --replace-edited concepts/<slug>` takes gbrain's version of one edited concept page. If `synthesize_concepts` is off, run `gbrain config set cycle.synthesize_concepts.enabled true` first. The edited text stays in `gbrain history concepts/<slug>`.

### Fixed
- `synthesize_concepts` no longer writes its summary over a concept page somebody edited. The page keeps its text, no model call is made for it, and the run names it once for each change (`skipped_edited` and `edited_named` in the phase details) (#13355).
