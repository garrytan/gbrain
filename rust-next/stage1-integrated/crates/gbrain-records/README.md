# gbrain-records

The record store for the native engine. Opt-in and not used by anything yet: PostgreSQL and PGLite stay GBrain's engines. Git is the system of record, and the store follows it. `gbrain-sources` puts the two together: it saves whole files here, commits them and has the store follow. A brain that follows Git takes page changes in no other way.

**What it is for:** a save costs what it changes, whether the brain holds a thousand pages or a million.

| File | What it does |
|---|---|
| `engine.rs` | Confirms a save once the log has it on disk. Saves that arrive together share one write. After a crash it applies what the store lacks |
| `log.rs`, `disk.rs` | The log: two files used in turn, 16 MB each. Every write to a file, so that tests can stop and undo it |
| `store.rs`, `change.rs`, `facts.rs` | One row for each page, text, chunk, version, link, entry, take, fact and request, in one [redb](https://docs.rs/redb) file, and every change it accepts. Older snapshots stay readable and never block a save |
| `follow.rs` | Takes over what a commit in Git changed |
| `names.rs` | What pages were called before, in a store that is made again |
| `files.rs`, `trust.rs`, `withdrawals.rs` | From files to pages, the same way for a save, a commit and a rebuild; how far a text is trusted; claims that nobody should see again |
| `beside.rs`, `rebuild.rs` | The small file `not-in-git` with all that Git doesn't have, and a new store from it, the log and the repositories |
| `access.rs`, `reads.rs` | Who is in and what they read, and the reads that ask |
| `saved.rs` | What each page says about itself, by page number, and the lists of readable pages that search uses |

## Who may read

**The owner decides who gets in. Whoever is in reads everything in the sources he was given, except what is marked private.** There are no other limits, no rules for folders, and nothing is worked out from what a page was made from.

- **Who is in:** a member the owner has added and hasn't disabled. The owner can name the sources a member reads, and a credential can name fewer but never more. Without a list from the owner, a member reads every source except those that are only for the brain's owner or belong to another member. A credential that belongs to no member has to name its sources. An agent that speaks for others (`Caller::acting_for`) reads what all of them may read. If that's one person, it gets what is private to him too.
- **The mark:** a page is private if its `visibility` is `private`, and a fact is if its `visibility` is anything but `world`. The links, entries, takes and facts on a private page are read by whoever reads the page. An older version that was private then stays so, also if the page is open today. A text has the lines of private facts in it, and who doesn't own the page gets it without them (`Body::open`).
- **Names:** a link shows only if both its pages do. What a page, entry, take or fact was made from (`taken_from`) names only pages that the reader may read, so a host that saves such a row again takes the list from `Snapshot::unchecked` and not from an answer.
- **Who reads what is private:** the members its source belongs to (`Source::owners`), or the brain's owner if it belongs to nobody. Nobody else does, and that goes for the brain's owner too when the source is somebody else's. The command line on the brain's own machine reads everything.
- **A private source** (`Source::private_to`) is for one person: a member, or `owner` for the brain's owner. Everything in it counts as marked private, so nobody has to mark each page. A change of the source that leaves the field out keeps it, and one that names somebody else is refused. Only `Change::OpenPrivateSource` takes it off, and that opens every page and fact there that isn't marked itself. `Newest::unmarked_in` says how many pages that is, for whoever asks first.
- **A source that has no `Source` of its own is closed** to everybody but the command line.
- **The store never sets the mark by itself and never drops it.** Leaving it out of a save changes nothing. If the page was deleted or renamed in between, that goes for each text with at least half of the lines that a private page of the name has said (`PrivateTexts`), and any other text is a new page. It also goes for a fact that is replaced, or leaves a private page or source that way, or is said again in the same words about the same person or thing, whichever of its names is used. Only `Change::LiftPrivate` lifts it, for one page or fact.
- **A purge takes the mark with the page.** Saved again after that, it's a new page.
- **What counts is what holds now.** Somebody who is disabled, or a page that is made private, counts from the next read on, also in a snapshot that was opened before. `Rights` holds for one question, so ask for it anew each time.
- **Junk in `quarantine`** is in no list and no answer, for anybody. The page itself can still be opened by its number.
- **An archived source** (`Source::archived`) is in no list for search, for anybody. Its pages can still be opened by their number.

A page you may not read answers as one that isn't there. `Snapshot::read_*` asks who is reading, and `Newest::readable` gives search the pages a caller may read.

**What the host has to do:**

- **Check who saves.** `Engine::commit` doesn't ask. That matters most for members, sources, settings, `LiftPrivate`, `OpenPrivateSource`, purges and imports.
- **Give every source a row, with whose it is, before anybody is let in,** also in a store that is built anew.
- **Take `acting_for` only from a credential that the owner lets speak for others,** and only for people who really hear the answer. The store believes it.
- **Mark what one of its jobs makes from a private page.** The store doesn't work that out, also not from `taken_from`. There is no such job yet: whoever builds the first one marks its result and writes it into the private page's own source, with a test.
- **Name `page` and `about` again when a fact is replaced.** The new one is where the save says, and not where the old one was.
- **Refuse a private save by somebody who couldn't read it back.** `Access::owners_of` says who can.
- **Put the private lines back** if somebody who doesn't own the page saves a text that he got without them. The store takes a save as it is, so the facts in those lines would go.
- **Never serve anything from `Snapshot::unchecked`.** It asks nobody, and is for building indexes and tests.
- **A member who leaves is stored as `disabled`.** There is no change that removes one.

## Saves and crashes

A save is confirmed when the log has it on disk. The store's file catches up twice a second, or at once when the log is full. Saves go on while the disk takes that in: redb's pages are written first, and what comes after its first sync is done once saves are let in again, in the same order. After a crash, a start reads the log from where the store's file ends.

- **A disk error stops all saving until a restart,** because only the log can tell whether the last save landed.
- **A torn last record is dropped,** as a save that was never confirmed. **A last record that the disk damaged later looks the same,** so it's dropped too. Damage before the last one stops the start, unless the store has those saves already.
- **A damaged row stops the start or the read.** Each has a checksum, so a wrong bit never opens a private page.
- **A log file that is missing or cut off stops the start** (`log_missing`), because the last saves may be only there. To go on without them, build the store anew.
- **A request id makes a save safe to repeat.** The same request gets the same answer for the next 250,000 changes, and after that is refused as already done.

## Following Git

`Engine::follow` takes one commit: the files it changed, as the host has read them. Their pages, links, entries, takes and facts change together, and the commit is noted in the same transaction. Once it returns, that's on disk. The same commit again changes nothing.

- **A save can be read before Git has it.** `Page::waits` is the number of the page's newest save that Git doesn't have. An older version of the file, from a commit that comes late, doesn't undo that save (`HasNewerSave`).
- **Changed outside GBrain, Git's version counts.** The page gets the file's text, and the text that was there is kept as a version. Whoever keeps the waiting saves keeps that one.
- **A page keeps its number** when its file moves, is swapped with another, or is deleted and comes back. A fact keeps its number as long as its words and what it's about stay the same.
- **A link says a name.** It waits for a page of that name if there is none, and goes on to the next page of the name if the one it led to is deleted.
- **A commit opens nothing.** A private page isn't in Git, so a missing file doesn't delete it. A file of its name gives it the file's text, and it stays private (`StaysPrivate`), also if the same commit moves it. Once the page is deleted or has another name, a file with another text is another page. A mark in Git's file counts at once, also while a newer save waits.
- **No commit brings back what was purged or withdrawn here.** The page isn't made (`WasPurged`), and the line isn't a fact. That goes by every name the page had. Another page with the same text is one.

**From nothing** (`Since::Nothing`), for the first commit, or if the history no longer has the one the store is at: the host names all files there are. Pages without a file are deleted and can be restored. Those Git doesn't have yet stay.

**Built anew:** if the store is gone, `Store::rebuild` makes one with the brain's number and salt, which goes on after its newest change. It opens in no other way until everything is in.

**What the host has to do:**

- **Never write a private page or a private fact into a file.** The answer to a save says `private`.
- **Name each file once in a commit, and say what was moved** (`File::from`). Without that, a renamed file is a new page, and what only the store knows about the old one stays with that.
- **Set `Fact::in_file` for a fact it writes into the page's file.** Such a fact goes when its line goes. Without it, the fact stays when the file doesn't have it.
- **Tell the owner** about `WasPurged` and `StaysPrivate`: the file in Git says something else than the store.
- **Keep what Git doesn't hold:** the salt, what is refused or stays private (`Reader::refused`, given back with `Writer::refuse_again`), the pages' earlier names (`Reader::other_names`, `Writer::names_again`), hashes of what private pages have said (`PrivateTexts`), members, sources, settings, private pages and private facts. What the host hasn't kept is lost with the store.

**In a brain that follows Git, the store does that by itself:** all of it is in `not-in-git`, which is written again at once when a commit changes something that only the store knows.

**A new store knows less than the old one:**

- Older versions, deleted pages, and facts that no file has are gone.
- Of a page that is purged only afterwards, it can refuse the texts it has seen. An older one from Git's history is new to it, unless the host names it with the purge.
- If a mark goes out of a file while there is no store, nobody knows that it was there. The page or fact is as open as the file says.

**There is no backup of the store itself.** Git and what the host keeps are the backup, and a store is built anew from them.

## Purges

**A purge takes the page or fact away from every reader, at once and for good. It is not physical erasure,** and nothing should call it that: the text can still be found by whoever has the files, and the answer to a purge names where (`still_in`).

**At once** nobody can read the page, also not in a snapshot that was opened before, and its rows are gone. Versions, links, entries, takes and facts on it go with it, and so do those taken from it on other pages, however far, also if they were taken from somewhere else as well. Pages that the brain's own jobs made from it, however far, are deleted, and the answer names them (`deleted`). They stay out of every answer: they may hold its words, so neither `RestorePage` nor an import brings their text back under their names. Written again under the same name, a page is new, and private if that one was. What a person wrote on such a page isn't destroyed, but an import refuses it as well (`page_purged`). The owner can read it on the machine with `Snapshot::unchecked` and save it again.

**It doesn't come back to this page** with a restart, a commit in Git or an import, nor in a store that is built anew with `Writer::refuse_again`. Changed by a word or under a name that the page never had, it's another text to the store.

| Where the text can still be | Until when |
|---|---|
| Git's history (`git_history`), if a file ever had it, and exported Markdown | Until the owner rewrites the history. This crate doesn't touch Git |
| Copies of the store's folder made before (`older_backups`) | Until they're deleted. One that is opened again has the page |
| Free space in the store's file and its log (`free_space`), in no answer | Until later saves use that space. Nothing overwrites it on purpose. A new store built from Git doesn't have it |
| Pages deleted along with it, which may hold its words | Until each of them is purged too, by the numbers in `deleted`, once what a person wrote there is saved elsewhere |
| The search indexes | Up to the indexes. This crate doesn't reach them |
| Snapshots of the disk or machine, and anything sent elsewhere | Not reached |

**It takes away what GBrain's own purge does, and no more** (`tests/shipped_purges.rs`), also once every deleted page that can be restored is:

- **What a person wrote stays,** also if it names the purged page, links to it, or says the same words. Only a page or fact whose job said what it read (`taken_from`) goes too, so a job has to name every page behind what it read, also the ones a fact was taken from. A fact that only says where it was read (`stays`) is hidden while that page is deleted, and stays on its own page once that one is purged. A fact that is moved to another page with `ReplaceFact` keeps only what it was taken from.
- **One addition:** a link that the purged page stated between two other pages goes too.
- **The text of other pages is never changed.** If a page repeats a purged fact in its own text, as in a facts table, whoever writes that text has to take it out.
- **Said again after the purge, the same words are new.** Nothing remembers that they once came from the purged page. `Change::PurgeFact` is the one that refuses its words from then on. It goes by the person or thing the fact is about, whichever of its names is used. Only capitals, spaces and a full stop at the end don't count: "the margin is 5%" stays when "the margin is -5%" is purged. A bare name without a page could be anybody, so a fact about one is refused once its words were purged for anybody.

**What stays of a purged page:** its number. The store also keeps a keyed hash of the text with each name of the page, so a commit or an import can leave it out, and for a purged fact one of its words. A person can save it again. The kept answer to an earlier save still holds the `revision` its caller chose for it.

**A brain from another database** is built from Git like any other. What Git doesn't say is given to it first:

- **What was purged or withdrawn there** (`Writer::load_purged`, `Writer::load_withdrawn`), by the hashes that database has. A purge there doesn't say the page, so it counts for every page of the source.
- **What pages were called before** (`Writer::names_again`), so that claims withdrawn under an old name stay away, and links to one lead there.
- **Whose each source is,** before anybody is let in.

`kept` holds what the store has no field for. Saves leave it alone, and only the brain's owner gets it from a read.

## Tests

`cargo test --release -p gbrain-records`

| Test | What it does | More of it |
|---|---|---|
| `access` | Who reads what, for each way of asking, and random changes against a simple model | `SEEDS=2000` |
| `facts` | Facts, links and entries while a page is renamed, deleted, restored and purged | |
| `imports` | What a brain from another database brings along | |
| `follow` | Commits that come late or from outside, moved files, private pages, and a store built from the files alone, against a simple model | `SEEDS=2000` |
| `random` | Random changes: a refused one changes nothing, and a killed brain is as it was | `SEEDS=700` |
| `store` | Saves from many agents at once, older snapshots, damaged and missing files | |
| `crashes`, `kills` | Stops at every write, whole, torn or lost with the power, and kills of a real process | `KILLS=400` |
| `purges` | Purged text is in no row and no answer, and stays away after kills and imports | `SEEDS=600` |
| `shipped_purges` | Compares what a purge takes away with GBrain's own purge, both ways | `PURGES=<file>`, written by `tests/record-purges.ts` |
