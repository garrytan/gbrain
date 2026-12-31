**On the opt-in Rust engine, what you type into a page's file stays, also if an agent's save replaces the file twice while your editor writes into it.**

### Fixed
- **Half of an edit could be lost.** Some editors write into the file itself instead of putting a new one in its place. If GBrain replaced the file twice in that moment, or if you saved it again before your edit was back, what the editor wrote last was gone. Now the edit goes back into the file. If the file has a newer one by then, the older one is in `.git/gbrain/kept` in that repository.
- **You can commit after GBrain was killed.** In a repository that keeps its branches in a reftable, a GBrain that was killed in the middle of a commit could leave all branches locked. `git commit` then said `cannot lock references` until GBrain ran again a minute later. Now it takes that lock only to move your branch, and lets go of it when it starts again. No text was lost by that.
