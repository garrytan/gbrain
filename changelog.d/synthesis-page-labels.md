---
important: security
---
**Pages the dream cycle writes keep the reading limits of the conversation they come from. Please upgrade, then run one read-only check on the pages you already have.**

This is a serious privacy fix. It matters if other people or agents can read your brain, you keep conversations in it that they may not read, and the dream cycle makes pages from conversations. If only you read your brain, nothing was exposed.

### Fixed

- A page made from a conversation that isn't open to everyone with access to its source is now stored with `visibility: private`. A conversation is limited when it's private, has a readers list or a folder rule, or has rows in its facts or takes tables that other readers don't see. A page made from an open conversation stays open.
- An open note you already had stays as it is. The dream cycle no longer adds text or a timeline line to it from a limited conversation, and the run's report lists what it left out under `left_out`.

### Changed

- `gbrain repair atom-fence-rows` and doctor's `atom_fence_rows` now also cover pages the dream cycle made from a conversation. Notes it only added text to are listed separately under `notes_added_to`, and the repair doesn't change them.

### What to do

1. Upgrade to this release.
2. Run `gbrain doctor --only atom_fence_rows --json`. It only counts and shows no text.
3. If `count` isn't 0, run `gbrain repair atom-fence-rows --source <id> --json` to see which pages. The command it prints makes exactly those private. You can undo that for a page by setting its `visibility` back to `world`.
4. If `notes_added_to` isn't 0, the same preview names those notes and the conversations. Remove the added text, or set `visibility: private` on the note.

Only the owner reads a hidden page afterwards, also when the conversation had a readers list. To share it with the same people, replace `visibility: private` with that list. Pages made from transcript files outside the brain aren't covered, because a file has no reading limits gbrain can read.
