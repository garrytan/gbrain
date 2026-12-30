# gbrain-sources

A brain whose pages are files in Git repositories, one for each source: a save is confirmed at once, is in Git within seconds, and the store follows Git. It joins `gbrain-records` (the store and its log), `gbrain-git` (the repositories) and a reader of files such as `gbrain-pages`. Opt-in and not used by anything yet.

**A save's state** (`State::code`):

| Code | Meaning |
|---|---|
| `waiting` | Confirmed and readable, and not in Git yet. It says why if it waits for a person |
| `in_git` | With its commit, and whether that was pushed |
| `private` | About a private page, so it stays out of Git |
| `conflict` | Somebody changed the same lines in Git. Git's version is live until a new save settles it |
| `undone` | A copy of what a save said, under a number of its own, also if the branch goes the same way twice: it was in Git, and somebody put back what was there before, or a Git command took it out without having seen it. Or a private page that was deleted said it, and Git has another page of that name now |
| `taken_out` | It was in Git, and somebody took its commit out of the branch, for example with `git reset`. Git's version is live. `git rebase --abort` and `git stash` can do that to a save that was committed while they ran. Then what it said is kept as `undone` as well |
| `over` | A later save took its place, or it had nothing for Git |

**What stays out of Git, unless the source is private as a whole:**
- A file that says `visibility: private`, also one that isn't a page, such as `README.md`. The queue has the only copy.
- What withdraws a private claim, or a claim about a private page. If a save has open files too, those go to Git and this part waits as `<id>:private`.
- **A private fact on an open page isn't accepted** (`private_fact`), because the whole file goes to Git. It belongs on a page that is private itself. If Git's file has that fact already, the save is fine.
- New files that the repository ignores, and files that Git passes through a filter, for example to encrypt them. They wait, and the reason says that a person has to commit them.

**What the host has to do:**
- **Say who wrote a page.** The store trusts a text as far as the file says (`trust_tier`, `captured_via` and the like, and a note behind a single claim), and as the user's own if it says nothing. So a program marks what it writes.
- **Check who saves,** in the `check` of `Brain::save`. It's asked with the members and sources that are there when the save is written. A save can go to any path in the source, also to one that another program runs, such as `.github/workflows/x.yml`.
- **Check who reads** before it hands on what `known`, `held`, `file`, `last` and `now` say. Those ask nobody.
- **Put private lines back or refuse** when somebody who doesn't own a page saves the text he got. He got it without the lines of private facts, so they would go.
- **Give a private source a repository of its own.** A folder in somebody else's isn't enough, because whoever has the repository reads it all. Saves to such a source are refused as `repository_shared`.
- **Show `Brain::now`** for each source: what waits for a person, where Git has another text than a private page that is read here, what went wrong, whether commits are pushed, and which hooks don't run.
- **Show the files that aren't pages, or not wholly** (`Reader::unread`), and why: they can't be read, another page has the name, their text was purged here, the mark is gone from the file while the page stays private, or their name isn't UTF-8.
- **Back up what Git doesn't have** with `Engine::copy_beside` (`gbrain-engine backup`), not by copying `not-in-git`: the newest saves can be only in the log beside it. With that file and the repositories the store can be made again; what was never pushed is lost with the disk.
- **Back up the search index's folder too,** if you don't want to pay twice. Git brings back everything except the embeddings, which are only in that folder. As long as it's there, none is paid for again. If it's lost, show the estimated price and wait for a yes before you make them all again; until then, search works by words.
- **A power cut:** Git leaves what a person commits in memory for up to half a minute. GBrain has it written before it commits on top, but if the power fails before that, his commit can be damaged, as it would be without GBrain. The status then names it, saves that were confirmed wait, and new ones are refused until he sets the branch back to the commit before. His file is still in the checkout.

**One more repository** comes while the brain is open: `Brain::ready` says whether it fits, then the host keeps it in its own list and says who reads it, and `Brain::follow` starts. Until the host has said who reads it, only the local caller does. It doesn't fit if its folder is inside another's, if it would share a repository with a source that is for one person alone, or if it's on another's branch and only one of them is pushed. A repository that can't be opened doesn't keep the others from opening: `Brain::gone` names it, `Brain::is_there` tries again, and what the store has of it can still be read. Only a store that has to be made again needs all of them.

**A page goes to another source** with `Brain::move_page`, in one save, for example from everybody's source to a private one or back:
- Everybody reads it at its new place at once, and its number, facts and withdrawn claims go with it. In Git, the new file comes first and the old one goes after it, as the save `<id>:out`. What the old source's Git doesn't have yet never gets there.
- **The old source's Git history keeps the text.** Say so before the move if `Brain::is_in_git`. There it's no deleted page: `last` still has the text, so the host asks `went_elsewhere` before it hands that out or brings it back.
- A page that leaves a private source gets `visibility: private` in its file, unless its owner opens it. The same call moves it back.
- Whoever moves it has to be able to read all of it, private facts included.
- A private page belongs to whoever owns the source it's in now. So the host refuses a move by somebody who couldn't read it there (`Access::owners_of`).
- Refused with `private_fact` if the store keeps a fact of an open page private that its file calls open, unless it goes to a source of one's own.
- Refused if the name is taken. If somebody makes a file of that name in Git meanwhile, both saves are held as `conflict` and the page is back where it was. If somebody changes the old file meanwhile, it stays, and `<id>:out` is held.
- A link on the moved page that finds no page in its new private source finds one in the source it came from. Whoever may not read that page sees no link. A link in a source that others read too leads into no private source, for its owner neither.

**A name is free again once its private page is gone.** Another text of that name in Git is another page, and as open as it says. What only the queue had of the deleted one is kept as `undone`. A purge leaves such a file in Git and names it in its answer.

- What a private page of a name has said stays private there, also after the store was made again: a text without the mark that has at least half of its lines is private too, and a save of one is refused as `mark_missing`. With `visibility: world` its owner opens it.
- A private page that saves have deleted and Git never had keeps its name in the queue until Git has another page of that name or its owner purges it, because the queue has the only copy. Until then, a save of another page is refused as `name_taken`.
- If the store is lost at the moment when Git gets another text in place of a private page that Git has too, the two can't be told apart from an edit. The page stays private until its owner opens it.

**When a person moves a file in Git,** its page keeps what only the store knows about it: that it's private, what was withdrawn or purged from it, and its earlier names. That also holds if he changes the text on the way, as long as half of its lines are the same. A private page that he splits into two files without the mark stays private in the one that is more like it.

**What it can't notice:** an edit of exactly the lines that a save had changed counts as a person's edit, also if it came from an editor with an older text. After a rebuild, only saves made since then are checked for that.

**When two changes count as the same lines:** as Git's own merge sees it. So a line that a person adds right beside a saved one ends as `conflict`, and so does a save whose line he put under another heading. Both texts are kept.

**A purge** takes some seconds in a large repository, because it reads all of Git's history of the page. It takes the page out of the branch and refuses every text that Git's history has of it, under each of its names. Git's history, the reflog and `.git/gbrain` still have the text.

| Test | What it does | More of it |
|---|---|---|
| `brain` | From a save to Git and back, with people who commit, push and edit | |
| `pages` | With the real reader: the store has the same rows after it was deleted and made again | |
| `harms` | One harm in each test: a save, an edit or a page that could be lost, and private or purged text that could get out or come back | |
| `rebuilds` | What only the store knows is known in a new one: what stays private, what was purged, and what a page was called before | |
| `embeddings` | A text goes to the model once, also after an edit and after the store was made again | `GBRAIN_REAL_MODEL=1` asks a real model, for less than a cent |
| `moved` | A person moves files, and what the store knows and they don't say goes along | |
| `moves` | Pages go from one source to another and back, with kills, lost stores and other people's edits in between | `ROUNDS=1000` |
| `kills` | A brain that is killed again and again, and loses its store now and then | `ROUNDS=1000` |
| `power` | The power fails while several save, on an ext4 disk of its own. Skipped without `GBRAIN_POWER=1`, because it mounts with `sudo` | `ROUNDS=10` |
