---
important: data-loss
---
**A full disk, a failed attachment download or a killed process no longer leaves your notes cut short or your brain folder stuck.**

### Fixed
- **Bringing in remote commits** (`gbrain sync`, `gbrain git commit-push --pull`, `gbrain sources refresh`, `gbrain sources push`, and the scheduled pulls). Git writes the incoming files one by one and moves the folder to the new commit at the end. When it stopped in between, the files already written stayed, the last one possibly cut short. Git took them for your own edits, so every later update was refused, and a commit in between published the cut-off notes. Now GBrain puts those files back at once, or before its next update or commit when the process was killed. Files you had changed or staged before the update are never touched. After a kill, a file that is missing or cut short could also be one you deleted or shortened since: GBrain puts it back, names it, and refuses a commit of it once, so you can make that edit again. While a file can't be put back yet because the disk is still full, `gbrain sync` and a commit of that file stop and name it, and other files can be committed.
- **Commands that rewrite a note in place** (`gbrain lint --fix` and the nightly lint fix, and `gbrain doctor --fix`). They emptied the file before they wrote it, so a full disk left it cut short. Now the whole new text is saved beside the note first, so a full disk leaves the old text. The note stays the same file, with its date and tags.

**If a note of yours was cut short earlier:** in a Git folder, `git log -p -- <file>` shows its whole text, and `git checkout <commit> -- <file>` brings it back. **If an earlier version left your folder stuck:** `git status` names the files in the way. `git diff HEAD -- <file>` shows what is in one, `git checkout HEAD -- <file>` puts an existing note back as it was, and an incoming note that is new here can be moved aside; then run `gbrain sync` again.

<!-- behavior-change: stopped_update_put_back_14140 -->

Contributed by @DaCal90.
