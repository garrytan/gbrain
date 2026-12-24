**Save a correction once with `gbrain correct --scoped` and later Claude Code and Codex prompts it fits show it, with its date and source.**

### Added
- `gbrain correct --scoped "<words>"` saves a private owner correction. In your own terminal, gbrain shows your words and which prompts will show them, and asks for a short code. Without `--source` it shows in your sessions in every source. It stores what you wrote and does not interpret it: add `--sends draft-only`, `ask-first` or `never` to also tell agents how to handle matching sends (gbrain stops the send itself while policy enforcement is on), and `--replaces <fact number>` to replace an earlier correction.
- The `save_scoped_correction` MCP tool lets an agent propose a correction. A proposal is shown to no agent until you run `gbrain rules approve <id>@<revision>` yourself.
- `gbrain rules retire <id>` undoes a saved correction and its prompt reminder together.
- `gbrain correct explain` now says when a brain is not eligible and why, for example because `access.serves` is set to `several`, and reports the count as null there instead of 0.

### Fixed
- Saving an owner correction is no longer refused with `writer_coordinator_required` on a managed brain. Saves and undos now go through the persistence coordinator.
- A correction about "the weekly update" now matches prompts such as "get the weekly update out". Words like daily, weekly and monthly count toward the subject when the correction has only one other distinctive word.

<!-- behavior-change: correct_scoped_owner_save -->
