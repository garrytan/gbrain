**On the opt-in Rust engine, what you type into a page's file isn't lost, also if an agent's save replaces the file twice while your editor writes into it.**

### Fixed
- **Half of an edit could be lost.** Some editors write into the file itself instead of putting a new one in its place. If GBrain replaced the file twice in that moment, or if you saved it again before your edit was back, what the editor wrote last was gone. Now all of it is in `.git/gbrain/kept` in that repository, and the file has the newer text.
- **You can commit after GBrain was killed.** In a repository that keeps its branches in a reftable, a GBrain that was killed in the middle of a commit could leave all branches locked. `git commit` then said `cannot lock references` until GBrain ran again a minute later. Now it takes that lock only for the moment in which it moves your branch, and when it starts again it takes a lock away that it left there. No text was lost by that.

@DaCal90 found a mistake in an earlier version of this change.
