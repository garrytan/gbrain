# Move a brain to the Rust engine, and back

`gbrain engine move` makes a Postgres or PGLite brain go on as a brain of the [opt-in Rust engine](../reference/engines-internals.md#the-rust-next-engine-a-preview).
`gbrain engine back` returns to the old one, with everything that was saved in between. The engine is a preview, and it doesn't have every command yet:
look at [what it has](../reference/engines-internals.md#the-rust-next-engine-a-preview) first. To try it without moving, [make a copy](copy-to-rust-engine.md).

## Over

```bash
gbrain engine move --to ~/brain-rust
```

The engine's program is fetched if it isn't here yet ([more](copy-to-rust-engine.md#do-it)).

1. It checks that everything can come along, and stops before it changes anything if not. [What can't](copy-to-rust-engine.md#what-it-cant-bring-over) is the same as for a copy, and is named with its number of rows. The skills and the empty history that gbrain itself puts into a new brain don't count. `--leave-out skills,tasks` moves the rest. The old brain keeps
   what was left out.
2. It copies everything into the new folder and compares both, row by row. Everybody can go on reading and saving meanwhile. (A PGLite brain is open in one program at a time, so there nobody else can.)
3. It closes the old brain for saves, and finishes those that were accepted. Reading goes on. Whoever saves now, also from a `gbrain serve` that has been running for days, is told that nothing was saved, and why.
4. It brings over what was saved since it began, and compares that too.
5. If all is the same, `config.json` names the new brain. The settings for searching, such as a reranker you turned off, go along. If they aren't, or if anything fails, the old one takes saves again.

Then restart every `gbrain serve` and every agent, and run `gbrain transcripts archive on` if new chats should be saved and the end doesn't say that they are. It also says how long the brain was closed.

What was hidden in your saved chats stays hidden, here and after `gbrain engine back`. If you moved with a version that didn't take that along, the next `gbrain transcripts archive run` gets it from the old brain, which has to be reachable for that one run. If it's gone for good, take `moved_from` out of `config.json`.

With a made-up brain of 1,000,000 pages on 8 processors the whole move took 2 hours and a quarter, with somebody saving every 20 seconds. The last part, when it's closed, took about 2 minutes, measured on its own with 20 changed pages. It takes longer the more was changed since the round before. A small brain takes minutes in all.

If a source is your own Git folder and gbrain commits there by itself ([Git durability](git-canonical.md)), the move finishes those commits when it closes the brain. Without that, gbrain writes files there and leaves the committing to you. What it saved or deleted since you first tried the move, in the last day, doesn't stop it: the Rust engine commits those pages, once you use the brain. So your agents can go on while you commit what a try named. A page with a private fact stays in its file, uncommitted, because the engine would commit it without that fact. A file that you changed, staged or deleted yourself meanwhile stops the move, which names it and takes saves again. Commit it, run `gbrain sync`, and run the same command once more: it goes on from what is copied.

If the disk of the new folder has no room for what comes next, the move stops with `disk_full` while 256 MB are still free, and the old brain takes saves again. Make room and run the same command once more: it goes on from what is copied.

When an agent changes a page that you wrote, the page has the edit at once, and a proposal waits for your decision. The Rust engine has no place for proposals and held saves. If some are there when you start, the move asks you to say `--leave-out proposals`. Those that come in while it copies don't stop it. Either way they stay in the old brain, where you decide them with `gbrain trust review` after `gbrain engine back`,
and all of them, with the text a page had before the edit, are in `~/.gbrain/moved-over/waiting.md`, which only you can read. The same goes for tasks and other kinds that the move leaves out: what comes in late stays in the old brain, and the end names it. Only a purge of takes or history, or a page that must be kept, still stops the move if it comes in meanwhile.

**Gmail, contacts and calendar get nothing new until you run** `gbrain sources add <name> --kind google` **once for each such source.** The end of the move names them, and `gbrain sync` and `gbrain doctor` do until then. The source keeps its settings and goes on where the old brain stopped, on the same pages, with what you wrote there. What you purged stays out. A page that was only deleted
in the old brain comes back with your notes when its mail thread, contact or event changes, as it did there. If it has a table of facts or takes, it comes back marked private. A source that sorts mail by sender (`--ingest-tiers`), keeps a list of private senders or gets its access through gbrain.io is refused, and its pages stay as they are. The move, `gbrain sync` and `gbrain doctor` say so for each: `gbrain engine back` lets the old brain read it again, and `gbrain sources archive <name>` ends the reminder and hides its pages from search.

**WhatsApp isn't collected on the Rust engine yet.** If you linked a number ([guide](message-apps.md)), no new message is saved after the move until you run `gbrain engine back`. `gbrain doctor` says so, and the move itself doesn't yet.

The old brain is still there, as it was. It takes no saves, so nobody goes on writing into both. `config.json` has its address under `moved_from`: leave it there.
**The moved brain can't be made again from its repositories alone.** Back up its whole folder, or keep the old brain.

It doesn't move yet:

- a brain whose address is only in `GBRAIN_DATABASE_URL` or `DATABASE_URL`, in your shell or in `~/.gbrain/.env`: write it into `config.json` first.

## What your agents read there

On the Rust engine every agent that is named as you, the brain's owner (`gbrain access owner`), reads all sources, private pages too. A key there has no list of sources. So the move asks you first, if the brain names an owner:

- **An agent of yours reads only some of the sources today.** The move names each key and app with the sources it reads, and agents over stdio (`--stdio-member`), which read only the shared ones and the source they start in. If it's fine that they read everything, run the same command with `--leave-out source-limits`. If you also leave out other kinds, name them together: `--leave-out connections,source-limits`.
- **A source belongs to somebody else, and no agent of yours reads it.** That is one set private to another member, or one that is linked to a member and not shared. Nothing is moved. If your agents may read it, add it to one of your keys with `gbrain auth rescope <key> --sources <all its sources>`. If they may not, keep the brain on its engine for now.

Nobody else reads more there than before.

## Pages that only certain readers may read

The Rust engine knows open pages and private ones, nothing between. If your brain has pages with `readable_by`, folder rules, or members who read only pages that name them, the first try moves nothing. It says how many pages that is about, which readers can't read them any more, and how many each of them loses. If you want that, run the same command with `--limited-as-private`:

```bash
gbrain engine move --to ~/brain-rust --limited-as-private
```

You have to be among the readers of each such page yourself. If you aren't, a private page there would be open to your agents and isn't today. So nothing is moved, with that option too. The command names those pages, and facts whose page is gone. Then you can:

- add yourself to a page: `gbrain repair visibility --source <id> --slug <page> --readers <its readers>,<you>`, or to the rule of its folder with `gbrain access rule add`,
- let your agents read all of them at once: `gbrain access owner reads-restricted on`.

These commands don't find an archived source. If such a page is in one, the message says so: run `gbrain sources restore <id>` first, and `gbrain sources archive <id>` when you are done.

What was made from such a page follows it. Another member's own memory (`memory/members/<name>`) stays closed to you, so keep a brain with that on its engine for now. An older version of a page whose list left you out doesn't stop the move: it's kept beside the page, where nobody is shown it, and is there again after `gbrain engine back`.

On the Rust engine:

- **Those pages are private.** Only you and your own agents read them, with their facts, links and older versions. A member who reads only pages that name him isn't let in at all.
- **The folders stay closed.** What is saved, moved or committed into a folder with a rule is private too. A page there can't be opened by itself: move it to another folder first.
- **A page that names readers is private,** also a new one. Its list stays in its file.

`gbrain engine back` gives each page its readers back, and each folder its rule. Until the last step they are private in the old brain too, so nobody reads them early if it stops halfway. What comes back differently is named:

- **A page that you changed there** is read by its former readers again, with the new text. Its older versions from there are for you alone. If they shouldn't read it any more, write `readable_by: []` into it before you go back: it's private already, so marking it private changes nothing.
- **A page that you opened there** goes back to its former readers. The old rule counts.
- **If you changed its list of readers,** those who are on the old one and the new one get it. If somebody new is on it, it stays private.
- **It stays private** if you moved it to another source or out of its folder, or if gbrain made it from other pages and it was changed.
- **A new page in a folder with a rule** is private as well. Take the line `visibility: private` out of it to let the folder's readers in.

In a Git folder of your own, such a page keeps its file, and what the Rust engine saves of it isn't committed. After the way back the new text is in its file, for you to commit.

## Notes in a Git folder of your own

A source that `gbrain sync` reads from your own Git repository stays there. The Rust engine goes on in the same folder and on the same branch, and makes no new repository. Nothing is written into it until the move is done.

Before it closes the brain, the move holds each page against its file in the last commit, and stops if you have to do something first. It names the pages and the command:

- **Changes nobody committed,** or commits that gbrain hasn't read. Commit them and run `gbrain sync --source <id>`.
- **A page and its file say different things.** Say once for all of them what counts: `--where-different page` writes the pages to their files with the first commit, and `--where-different file` reads the files into the pages. Look at the list first: what doesn't count is only in the old brain, or in Git's history, afterwards.
- **A folder it can't go on in:** one that isn't a Git repository, is only a part of one, shares one with another source, or is only read here.

After that:

- **Each save is committed** to your repository, on this machine. The old engine did that only with [Git durability](git-canonical.md) on.
- **Those commits have your name,** the one that `git config user.name` and `user.email` say there. What only members of your brain saved has their names, and the message says who saved what. If Git has no name for you, it's the name that the brain has for its owner.
- **It works with branches in a reftable** (`git init --ref-format=reftable`) as with those in files. That needs Git 2.45 or newer.
- **It's pushed only if the old brain pushed.** Otherwise nothing leaves this machine. When somebody replaced the remote's history, pushing stops until you say which one counts, as before. `gbrain doctor` names the commands.
- **Private pages aren't committed.** The old engine commits them too when Git durability is on. A file of theirs that is in Git already stays there as it is, and the move names it.
- **Marking a page private closes that page,** with its facts and links, and also what was made from it: atoms, events, summaries and every page that names it in `derived_from`, by its slug or [with a link](access-designations.md), as in the old engine. That holds however and whenever they were saved. They get no mark of their own, so they open again when you take the mark off the page: save it with `visibility: world`.
  `gbrain repair visibility` isn't there: to mark a page, save it with `visibility: private`.
  Only if you purge that page, or if one of the two goes to another source without the other, what was made from it gets the mark itself, because nothing else would keep it closed. You can take it off.
  A page with an older label such as `access: confidential` is marked private there too, so what was made from it is closed on the engine, although the old engine shows it. After `gbrain engine back` everybody who read it before reads it again, unless you changed one of the two on the engine. Then `engine back` names the page that is marked private now.
- **Atoms, questions and concepts that gbrain made are for you alone** until they say `visibility: world`, as in the old engine.
- **Only the mark keeps a page out of Git.** A page that is closed with another and has no mark is committed when it changes, like an open one. If others can read the repository, mark it too.
- **Pages that were never in Git stay out of it,** such as those in folders that `gbrain.yml` lists under `db_only`. The move names the others.
- **A folder you add to `db_only` later stays out too,** from its next save on, also while the engine runs. Pages of it that Git has already keep what they said there, and their next changes stay in the brain. A fact you forget on such a page is forgotten for everyone who reads the repository. One you replace is still current in Git's older text, and the answer says so. Take them out with `git rm --cached` if you like: the pages stay. While `gbrain.yml` can't be read clearly, no page of that source is committed, and `gbrain doctor` says why.
- **What you change in a file by hand isn't written over.** A page saved meanwhile waits until you commit the file or undo the change.
- **Don't let the old brain write there.** It is closed, so its `gbrain sync`, its running servers and its nightly work change nothing in that folder. Restart them all the same.

`gbrain engine back` reads what is committed there, and the old brain goes on from that commit. It adds no commit of its own, and the next `gbrain sync` has nothing to do for those pages. Where GBrain pushes your notes, it also pushes what the Rust engine hadn't pushed yet, and names each source where that didn't work, with the command that tries again. `--discard` pushes nothing. A page whose file you renamed there keeps its links, facts and history under the new name.
Private pages saved in between get a file in the folder that isn't committed, as the old engine always writes them.
A save that still waited for one of your files comes back too, and your file stays as you left it. When you commit it, `gbrain sync` holds it and asks which of the two counts.
What the Rust engine committed stays in your history. That is also so with `--discard`, and the next `gbrain sync` would then read it: use `git revert` first if you don't want it.

## Back

```bash
gbrain engine back
```

First it marks everything private that is private in one of the two brains, so nothing private is open even if it stops halfway. Then it saves into the old brain what isn't as it was copied: new and changed pages, those that were moved to another source, deleted, restored or purged, private marks, settings for searching, facts, takes, timeline entries, and the older versions
that were made since. A purged page is purged there too. Then it compares, opens the old brain and changes `config.json` back. Pages nobody touched stay exactly as they were.
The files in the old brain's own folder follow its pages. If you changed one of those files by hand in the meantime, the page wins, and your text is kept in `~/.gbrain/moved-back` and named. If gbrain was upgraded since the move, it upgrades the old brain first.
Mail, contacts and events that came meanwhile go along too, and the old brain's next `gbrain sync` goes on with them. A contact whose name changed in Google keeps its one page, with what you wrote on it.
If the Rust engine had set a save aside, because the page's file in Git said something else by then, its text is kept in `~/.gbrain/moved-back` too, and named.

You don't have to stop your agents for it. What they save until the old brain is in use again comes along. After that, a `gbrain serve` that was started before still has the Rust engine's brain open: it saves and reads nothing any more, and its answer says to restart it. Restart it, or the agent that has it open, and send that save again.

What doesn't fit isn't forced in, and nothing you saved is lost:

- **A page says something else, or the old brain doesn't take it.** Postgres refuses a few names, such as `notes/nul`, and drops fields that only its own checks may set, such as `embed_skip`. The same goes for a fact that the old brain has ended or doesn't take. Each is held: it goes back all the same,
  names every one in a line, and writes those lines to `~/.gbrain/moved-back/held.md` and the text those pages have on the Rust engine to `~/.gbrain/moved-back/<source>/<page>.md`, with what they said before beside it. You decide what becomes of them. Private pages are among them, and only you can read these files.
  `gbrain engine back --only-if-same` stays on the Rust engine instead.
- **A page you deleted is still a file in Git,** in a folder that the old brain only reads. A private page's file stays there, because the Rust engine doesn't commit private pages. The page is deleted in the old brain, but `gbrain sync --full` would make it live again from its file. So it's named with that file: remove it and commit that.
- **A whole page is missing, a purged one is still there, or something private would be open.** That always stops it. It names what it is, and the Rust engine stays in use.

`gbrain engine back --discard` opens the old brain without what was saved since. What you turned on or off there for chats, Google and search holds all the same. The folder of the Rust engine stays, but nothing is saved in it from then on: agents that weren't restarted are told so. To open it again all the same, delete `moved-back.json` in it. Use `--discard` if that folder is lost.
Once `gbrain engine back` has begun, the old brain has part of what was saved, and purged pages are gone from it. So `--discard` is refused as long as that folder is there: finish the way back instead.

Some things are different afterwards:

- **Private pages you opened there** can be private again in the old brain, because a save opens no page in it. Each is named. `gbrain sync --full` opens those whose file in Git says `visibility: world`.
- **A page you restored there,** whose file somebody had taken out of Git, is in the old brain's database only, if gbrain just reads that folder.
- **Who reads a source.** If others read a source on the Rust engine than in the old brain, only you read it in the old brain afterwards, and a member whose reading was changed is disabled there. Both are named, and gbrain doesn't guess which of the two you meant.
  Members who were added are only named: add them yourself. A source that was added is there, without a folder.
- **Embeddings.** Changed pages have new passages. `gbrain embed --stale` makes and pays for their embeddings. Until then words find them.
- **Links and timeline entries of a changed page** are read again from its text, as with any save.
- **A changed page counts as changed on the day it comes back.** When it was changed on the Rust engine isn't brought along yet.

The new folder belongs to a brain that went back, so nothing opens it any more. Delete it when you like. To move again, name another folder.

## If it stops

Run the same command again: both go on where they were, and doing one twice changes nothing. While one is running, another one is refused and changes nothing. To undo a move that stopped halfway, run `gbrain engine back`. It opens the old brain, which has everything.

Exit code 0 means done. 1 means not done, and the brain you had is the one in use. `--json` answers in JSON.

Both need the role that owns gbrain's tables, because the lock is in the database: one function and its triggers (`gbrain_closed`), which are gone when the brain opens again.
`gbrain engine back` also needs a direct address, not one of a pooler in transaction mode. Put it into `database_url` under `moved_from` if it says so.
