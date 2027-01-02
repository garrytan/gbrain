---
important: data-loss
---
**Commands that change your notes, and backups, no longer take a note that a stopped update cut short for your own text.**

### Fixed
- **After an update that was killed**, `gbrain lint --fix`, `gbrain check-backlinks fix`, `gbrain frontmatter validate --fix`, `gbrain frontmatter generate --fix`, `gbrain sync --working-tree` and `gbrain backup create` put the cut-off notes back first. Before, they changed, imported or saved the cut-off text. `gbrain sources refresh` does the same when your folder also has commits that aren't pushed yet. A backup names a folder whose files can't be put back yet. In a Git folder that GBrain doesn't manage, adding a timeline entry, a fact or a take does it too. What GBrain itself writes or removes before the files are back stays as GBrain left it.
- **After an update that stopped part-way**, a note you deleted before it stays deleted; before, committing that deletion could push the note cut short. Notes that Git hadn't reached keep what you do with them while an attachment still can't be written. And `gbrain git commit-push` no longer reports a commit as failed when it reached the remote and only the files here have to wait; it says that the checkout lags behind.
- **A feed that was held because its author's name didn't match** is tried again once the name on your own page matches.
- **People whose page has their name in two scripts** (Thai beside Latin, a Hawaiian ʻokina): published works are linked to that person's page.
- **Chats without times whose answer is a timed plan with text under each item.** GBrain read the items of the plan as the speakers and left out what you had written. A chat between You and ChatGPT, or User and Assistant, keeps its messages now. A page that was set aside is read again with `gbrain extract-conversation-facts --slug <page> --force`.
- **Doctor names an exclusion list that can't be read** as the reason why saved pages wait for their facts, and the atoms backlog no longer counts pages that the list leaves out.
- **Notes keep their file permissions** when GBrain saves them again, whichever command does it.

Contributed by @DaCal90.
