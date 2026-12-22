**Save a correction once with `gbrain correct --scoped` and later Claude Code and Codex prompts on that subject show it, with its date and source.**

### Added
- `gbrain correct --scoped "<words>"` saves a private owner correction. In your own terminal, gbrain shows your words, how it will treat them (draft only, ask first, do not send, or guidance that never blocks a send) and any earlier correction they replace, then asks for a short code.
- The `save_scoped_correction` MCP tool lets an agent propose a correction. A proposal is shown to no agent until you run `gbrain rules approve <id>@<revision>` yourself.
- `gbrain rules retire <id>` undoes a saved correction and its prompt reminder together.
- `gbrain correct explain` now says when a brain is not eligible and why, for example because `access.serves` is set to `several`, and reports the count as null there instead of 0.

### Fixed
- Saving an owner correction is no longer refused with `writer_coordinator_required` on a managed brain. Saves and undos now go through the persistence coordinator.
- A correction about "the weekly update" now matches prompts such as "get the weekly update out". Words like daily, weekly and monthly count toward the subject when the correction has only one other distinctive word.

<!-- behavior-change: correct_scoped_owner_save -->
