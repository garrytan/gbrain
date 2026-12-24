---
important: data-loss
---
**GBrain's upkeep no longer deletes the first sentence of a note that sounds like an assistant's reply.**

### Fixed

- `dream`, `maintain`, autopilot and an open `gbrain serve` run lint by themselves. Lint took a first line such as "Sure! Here are the door codes: front 4512" for something an assistant had written and removed it, up to the first period. "Certainly. Here is what Bob agreed on: he pays 1.5 million by Friday" became "5 million by Friday", and nothing named the note. These runs, and the `lint` and `lint-fix` jobs, now leave such a line as written and only report it. Fixes #13987. Contributed by @DaCal90.
- `gbrain lint <folder> --fix`, which you run yourself, still removes a line that only announces the page below it, such as "Of course. Here is the brain page for Acme Example." It takes whole lines only, and never one that says more than that. `gbrain lint` shows the whole line first. A managed brain refuses `lint --fix`, as before: there you edit the note.
- A run that changes notes by itself now names each one: on stderr, in the report of `gbrain dream` and `gbrain maintain`, and in `gbrain maintain --status --json`. The one change it still makes is to unwrap a note that sits whole inside a Markdown code fence, which keeps every word.
- In a plain notes folder, lint no longer writes over a note you saved while it was running, puts back one you deleted, or rewrites one that isn't UTF-8. It leaves the file for the next run.

To find a sentence an earlier run removed, look at `git log -p` in the notes folder, or at `gbrain history <note>` on a managed brain, where `gbrain revert <note> <version> --force` brings that version back.

<!-- behavior-change: lint_unattended_keeps_first_line_13987 -->
