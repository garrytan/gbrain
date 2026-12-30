**After somebody replaced the history of your brain's Git remote, gbrain says at each step how to go on.**

### Fixed
- After you take over the new history, a page that only the old one had stays in your brain without its file, and a save to it was refused without a way on. The refusal now names the command that writes the file again and keeps the page.
- The answers of `forget` say that the backup waits because the remote's history was replaced, as those of other saves already do.
- When you put a deleted remote branch back with the command gbrain printed, doctor kept warning until the next save. It now names the command that checks the remote and ends the warning.
- `gbrain sources refresh` in a checkout with only the newest commits (`git clone --depth 1`) gets the missing ones instead of calling the history replaced.
- A repository that Git fetches over HTTPS and pushes to over SSH, or that pushes to a second address too, now counts as one repository. If somebody takes a commit out of it, gbrain waits for you there as well instead of sending the commit back.
