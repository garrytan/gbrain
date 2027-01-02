---
important: data-loss
---
**GBrain's next commit takes along the page changes it couldn't commit before, and no command takes a note that a stopped update cut short for your own text.**

### Fixed
- **Page changes in a folder that GBrain commits for you.** GBrain keeps a list of its own page changes that it couldn't commit, for example while another program held Git's lock, and adds them to its next commit. Four reasons were missing: a merge, rebase or cherry-pick of yours was still open, an update of the folder had been stopped and Git couldn't say what it left, a filter such as git-crypt or Git LFS couldn't start, or Git couldn't write into its own folder. And when Git couldn't read the folder's state, the list was emptied. Such a change stayed in the folder and never reached the remote. Now these changes go on the list too, and it keeps them until they're committed. `gbrain git commit-push --pending` commits and pushes the list at once. A file that Git can't store no longer holds up the others: they're committed, and the command names the one that's left.
- **A waiting page that you edit stays yours to commit.** The list now also records what GBrain wrote. GBrain commits a page from the list only while the file still holds exactly that; `gbrain git commit-push --pending` names the others, and you commit them by name when your edit is finished.
- **After an update that was killed**, `gbrain lint --fix`, `gbrain check-backlinks fix`, `gbrain frontmatter validate --fix`, `gbrain frontmatter generate --fix`, `gbrain sync --working-tree` and `gbrain backup create` put the cut-off notes back first. Before, they changed, imported or saved the cut-off text. `gbrain sources refresh` does the same when your folder also has commits that aren't pushed yet. A backup names a folder whose files can't be put back yet. In a Git folder that GBrain doesn't manage, adding a timeline entry, a fact or a take does it too. While Git can't say which files are incomplete, for example because a filter's program is missing, these commands leave such a note alone and say why; a timeline entry is kept in the database then. What GBrain itself writes or removes before the files are back stays as GBrain left it.
- **After an update that stopped part-way**, a note you deleted before it stays deleted; before, committing that deletion could push the note cut short. Notes that Git hadn't reached keep what you do with them while an attachment still can't be written. And `gbrain git commit-push` no longer reports a commit as failed when it reached the remote and only the files here have to wait; it says that the checkout lags behind.
- **A feed that was held because its author's name didn't match** is tried again once the name on your own page matches.
- **People whose page has their name in two scripts** (Thai beside Latin, a Hawaiian ʻokina): published works are linked to that person's page.
- **Chats without times whose answer is a timed plan with text under each item.** GBrain read the items of the plan as the speakers and left out what you had written. A chat between You and ChatGPT, or User and Assistant, keeps its messages now. A page that was set aside is read again with `gbrain extract-conversation-facts --slug <page> --force`.
- **Doctor names an exclusion list that can't be read** as the reason why saved pages wait for their facts, and the atoms backlog no longer counts pages that the list leaves out.
- **Notes keep their file permissions** when GBrain saves them again, whichever command does it.

**If you think a change is still waiting from before:** `git status` in the folder names it, and `gbrain git commit-push -m "<message>" -- <file>` commits and pushes it.

Contributed by @DaCal90.
