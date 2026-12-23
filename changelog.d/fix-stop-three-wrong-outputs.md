**GBrain stops building concept pages by default, taking facts from brainstorm and lsd ideas, and repeating a page's own text as facts about it.**

<!-- behavior-change: concept_pages_off_by_default_13355 -->
<!-- behavior-change: saved_ideas_no_facts_14208 -->
<!-- behavior-change: own_page_facts_not_saved -->

### Changed
- The `synthesize_concepts` step of the dream cycle is off by default on new and existing installs, because it can replace text already on a concept page (#13355). This holds for autopilot, the maintenance job and `gbrain dream`, and wherever the schema pack is set (database, `~/.gbrain/config.json` or `GBRAIN_SCHEMA_PACK`). Existing concept pages stay as they are. `gbrain config set cycle.synthesize_concepts.enabled true` turns the step on.

### Fixed
- Automatic fact extraction no longer reads pages that `gbrain brainstorm` or `gbrain lsd` saved, including pages saved by earlier versions; new idea pages also carry `facts_backstop: false`. A note a person wrote under `wiki/ideas/` is still read (#14208). Contributed by @DaCal90.
- Automatic fact extraction no longer saves a fact about the page it was read from (#14254). Facts about anything else on the page are saved as before, and so is everything stated with `remember`, with `extract_facts` or in a `## Facts` table.

### Added
- `gbrain facts leftovers [--source <id>] [--json]` lists the facts earlier versions saved from brainstorm and lsd ideas, each with the `gbrain forget` line that withdraws it, and counts the facts filed on the page they were read from. It changes nothing.
