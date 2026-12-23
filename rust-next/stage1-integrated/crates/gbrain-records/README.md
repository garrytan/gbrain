# gbrain-records

The record store for the native engine. Opt-in and not used by anything yet: PostgreSQL and PGLite stay GBrain's engines. Git is the system of record, and the store follows it. Nothing calls `follow` yet.

**What it is for:** a save costs what it changes, whether the brain holds a thousand pages or a million.

| File | What it does |
|---|---|
| `engine.rs` | Confirms a save once the log has it on disk. Saves that arrive together share one write. After a crash it applies what the store lacks |
| `log.rs`, `disk.rs` | The log: two files used in turn, 16 MB each. Every write to a file, so that tests can stop and undo it |
| `store.rs`, `change.rs`, `facts.rs` | One row for each page, text, chunk, version, link, entry, take, fact and request, in one [redb](https://docs.rs/redb) file, and every change it accepts. Older snapshots stay readable and never block a save |
| `follow.rs` | Takes over what a commit in Git changed |
| `access.rs`, `reads.rs` | Who is in and what they read, and the reads that ask |
| `saved.rs` | What each page says about itself, by page number, and the lists of readable pages that search uses |
| `backup.rs` | Backups, the list of purges, and restores |

## Who may read

**The owner decides who gets in. Whoever is in reads everything in the sources he was given, except what is marked private.** There are no other limits, no rules for folders, and nothing is worked out from what a page was made from.

- **Who is in:** a member the owner has added and hasn't disabled. The owner can name the sources a member reads, and a credential can name fewer but never more. Without a list from the owner, a member reads every source except those that are only for the brain's owner or belong to another member. A credential that belongs to no member has to name its sources. An agent that speaks for others (`Caller::acting_for`) reads what all of them may read. If that's one person, it gets what is private to him too.
- **The mark:** a page is private if its `visibility` is `private`, and a fact is if its `visibility` is anything but `world`. The links, entries, takes and facts on a private page are read by whoever reads the page. An older version that was private then stays so, also if the page is open today.
- **Who reads what is private:** the members its source belongs to (`Source::owners`), or the brain's owner if it belongs to nobody. Nobody else does, and that goes for the brain's owner too when the source is somebody else's. The command line on the brain's own machine reads everything.
- **The store never sets the mark by itself and never drops it.** Leaving it out of a save changes nothing, also if the page was deleted or renamed in between, and also for a fact that is replaced or said again in the same words about the same person or thing, whichever of its names is used. Only `Change::LiftPrivate` lifts it, for one page or fact.
- **A purge takes the mark with the page.** Saved again after that, it's a new page.
- **What counts is what holds now.** Somebody who is disabled, or a page that is made private, counts from the next read on, also in a snapshot that was opened before. `Rights` holds for one question, so ask for it anew each time.
- **Junk in `quarantine`** is in no list and no answer, for anybody. The page itself can still be opened by its number.
- **An archived source** (`Source::archived`) is in no list for search, for anybody. Its pages can still be opened by their number.

A page you may not read answers as one that isn't there. `Snapshot::read_*` asks who is reading, and `Newest::readable` gives search the pages a caller may read.

**What the host has to do:**

- **Check who saves.** `Engine::commit` doesn't ask. That matters most for members, sources, settings, `LiftPrivate`, purges and imports.
- **Take `acting_for` only from a credential that the owner lets speak for others,** and only for people who really hear the answer. The store believes it.
- **Refuse a private save by somebody who couldn't read it back.** `Access::owners_of` says who can.
- **Never serve anything from `Snapshot::unchecked`.** It asks nobody, and is for importing, building indexes and tests.
- **A member who leaves is stored as `disabled`.** There is no change that removes one.

## Saves and crashes

A save is confirmed when the log has it on disk. The store's file catches up twice a second, or at once when the log is full. Saves go on while the disk takes that in: redb's pages are written first, and what comes after its first sync is done once saves are let in again, in the same order. After a crash, a start reads the log from where the store's file ends.

- **A disk error stops all saving until a restart,** because only the log can tell whether the last save landed.
- **A torn last record is dropped,** as a save that was never confirmed. **A last record that the disk damaged later looks the same,** so it's dropped too. Damage before the last one stops the start, unless the store has those saves already.
- **A damaged row stops the start or the read.** Each has a checksum, so a wrong bit never opens a private page.
- **A log file that is missing or cut off stops the start** (`log_missing`), because the last saves may be only there. To go on without them, restore from `records.redb` into an empty folder.
- **A request id makes a save safe to repeat.** The same request gets the same answer for the next 250,000 changes, and after that is refused as already done.

## Following Git

`Engine::follow` takes one commit: the files it changed, as the host has read them. Their pages, links, entries, takes and facts change together, and the commit is noted in the same transaction. Once it returns, that's on disk. The same commit again changes nothing.

- **A save can be read before Git has it.** `Page::waits` is the number of the page's newest save that Git doesn't have. An older version of the file, from a commit that comes late, doesn't undo that save (`HasNewerSave`).
- **Changed outside GBrain, Git's version counts.** The page gets the file's text, and the text that was there is kept as a version. Whoever keeps the waiting saves keeps that one.
- **A page keeps its number** when its file moves, is swapped with another, or is deleted and comes back. A fact keeps its number as long as its words and what it's about stay the same.
- **A link says a name.** It waits for a page of that name if there is none, and goes on to the next page of the name if the one it led to is deleted.
- **A commit opens nothing.** A private page isn't in Git, so a missing file doesn't delete it. A file of its name gives it the file's text, and it stays private (`StaysPrivate`).
- **No commit brings back what was purged or withdrawn here.** The page isn't made (`WasPurged`), and the line isn't a fact.

**From nothing** (`Since::Nothing`), for the first commit, or if the history no longer has the one the store is at: the host names all files there are. Pages without a file are deleted and can be restored. Those Git doesn't have yet stay, imported ones too.

**Built anew:** if the store is gone, `Store::rebuild` makes one with the brain's number and salt, which goes on after its newest change. It opens in no other way until everything is in.

**What the host has to do:**

- **Never write a private page or a private fact into a file.** The answer to a save says `private`.
- **Name each file once in a commit, and say what was moved** (`File::from`). Without that, a renamed file is a new page, and what only the store knows about the old one stays with that.
- **Set `Fact::in_file` for a fact it writes into the page's file.** Such a fact goes when its line goes. Without it, the fact stays when the file doesn't have it.
- **Tell the owner** about `WasPurged` and `StaysPrivate`: the file in Git says something else than the store.
- **Keep what Git doesn't hold:** the salt, the words that are refused (`Reader::refused`, given back with `Writer::refuse_again`), members, sources, settings, private pages and private facts. What changed there since the last backup is lost with the store, unless the host has it.

**A new store knows less than the old one:** names that a page had before, unless the host follows the commits that moved it, older versions, and facts that no file has.

## Purges, backups and restores

**A purge cleans this brain. Earlier backups may still hold the text.** It is not physical erasure, and nothing should call it that.

1. **At once** nobody can read the page, and its rows are gone. Versions, links, entries, takes and facts on it go with it, and so do those taken from it on other pages, however far, also if they were taken from somewhere else as well. Pages that the brain's own jobs made from it, however far, are deleted, and the answer names them (`deleted`). They stay out of every answer: they may hold its words, so no restore or import brings their text back. Written again under the same name, a page is new, and private if that one was. What a person wrote on such a page isn't destroyed, but an import refuses it as well (`page_purged`). The owner can read it on the machine with `Snapshot::unchecked` and save it again.
2. **Then, by itself,** the log is emptied, and free space in the store's file is overwritten. That waits for reads that began before the purge, also that of a backup being made. Until all of it is done, `finished` is `false`. If the brain is closed or killed meanwhile, that part begins again at the next start.

| Where | After a purge |
|---|---|
| The store's file and the log | Gone, once the purge is finished |
| Pages deleted along with it, which may hold its words | **Still in the file,** in no answer. Purge each of them too, by the numbers in `deleted`, once what a person wrote there is saved elsewhere |
| Backups made before | **Still there.** A restore leaves out what its list of purges says |
| The search indexes | Up to the indexes. This crate doesn't reach them |
| A brain restored from a backup | A brain of its own. Purge there too |
| Disk, volume and virtual machine snapshots, spare blocks of an SSD | Not reached |
| Exported Markdown, Git repositories, and anything sent elsewhere | Not reached |

**It takes away what GBrain's own purge does, and no more** (`tests/shipped_purges.rs`), also once every deleted page that can be restored is:

- **What a person wrote stays,** also if it names the purged page, links to it, or says the same words. Only a page or fact whose job said what it read (`taken_from`) goes too, so a job has to name every page behind what it read, also the ones a fact was taken from. A fact that only says where it was read (`stays`) is hidden while that page is deleted, and stays on its own page once that one is purged. A fact that is moved to another page with `ReplaceFact` keeps only what it was taken from.
- **One addition:** a link that the purged page stated between two other pages goes too.
- **The text of other pages is never changed.** If a page repeats a purged fact in its own text, as in a facts table, whoever writes that text has to take it out.
- **Said again after the purge, the same words are new.** Nothing remembers that they once came from the purged page. `Change::PurgeFact` is the one that refuses its words from then on, also in a brain restored from an older backup. It goes by the person or thing the fact is about, whichever of its names is used. A bare name without a page could be anybody, so a fact about one is refused once its words were purged for anybody.

**What stays of a purged page:** its number. The store also keeps a keyed hash of the text, so an import can leave it out, and for a purged fact one of its words. A person can save it again. The kept answer to an earlier save still holds the `revision` its caller chose for it.

**Backups:** `Store::backup(file)` copies the brain into one file, outside its folder. A copy of `records.redb` alone is not a backup. `<file>.lock` keeps two brains from writing there at once. A process that's killed leaves `<file>.new`, which can hold as much as a backup, until the next one to that place.

**The list of purges:** `Store::purges()` gives everything purged in this brain, without any text. **The host keeps the newest list in a place that outlives the store,** because an old backup brings a purged page back if nobody says that it was purged.

**Restores:** `backup::restore(file, folder, purges, …)` makes a new brain in an empty folder, without what is on the list. That brain's own list then has those purges too.

- **If the list lacks a purge that the backup knows of,** `list_was_whole` is `false`: it's too old or another brain's, and pages purged since may be back. A list that is only older than the last purge can't be told from the newest.
- **The restored brain has the members, sources and marks of the backup,** so what was made private or who was disabled since has to be set again.
- **Cut short, there is no brain there,** and it can start over.

**Imports** use `Writer::load_*`, which take the numbers the pages and facts are to have.

- **Load pages that are there before deleted ones of the same name.** A name then stands for the page it stands for now.
- **Nothing is changed on the way.** The mark stays as it was, and `kept` holds what the store has no field for. Later saves leave it alone, and only the brain's owner gets it from a read.
- **What was purged before stays refused:** `load_purged` and `load_withdrawn` take the hashes the other database has. A page that may hold words of a purged one is loaded as deleted, with `words_purged`.
- **A brain that's half loaded doesn't open.** `Writer::loading` says how far it is, in the same transaction as the rows. Until that's taken away, only `Store::open_loading` opens it.

**Links to another source** come only from an import so far. A save can't name such a page, so it leaves the link.

## Tests

`cargo test --release -p gbrain-records`

| Test | What it does | More of it |
|---|---|---|
| `access` | Who reads what, for each way of asking, and random changes against a simple model | `SEEDS=2000` |
| `facts` | Facts, links and entries while a page is renamed, deleted, restored and purged | |
| `imports` | Rows, numbers and purges from another database | |
| `follow` | Commits that come late or from outside, moved files, private pages, and a store built from the files alone, against a simple model | `SEEDS=2000` |
| `random` | Random changes with kills in between, and a restore against the brain it came from | `SEEDS=700` |
| `store` | Saves from many agents at once, older snapshots, damaged and missing files | |
| `crashes`, `kills` | Stops at every write, whole, torn or lost with the power, and kills of a real process | `KILLS=400` |
| `purges` | Purged text is gone from the files, and stays away after restores and imports | `SEEDS=600` |
| `shipped_purges` | Compares what a purge takes away with GBrain's own purge, both ways | `PURGES=<file>`, written by `tests/record-purges.ts` |
