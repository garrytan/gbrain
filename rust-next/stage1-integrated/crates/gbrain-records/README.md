# gbrain-records

The record store for the native engine. Opt-in and not used by anything yet: PostgreSQL and PGLite stay GBrain's engines.

**What it is for:** a save should cost what it changes. One page edited is a few disk pages written, whether the brain holds a thousand pages or a million.

| Piece | What it does |
|---|---|
| `engine.rs` | Confirms a save once `gbrain-wal` has it on disk. Saves that arrive together share one write. After a crash it applies what the store lacks |
| `store.rs` | One encrypted row for each page, text, chunk, version, link, fact and request, in one [redb](https://docs.rs/redb) file. Older snapshots stay readable and never block a save |
| `access.rs` | `Access::may_read`, the one place that decides who reads a page: direct reads, older snapshots and search |
| `keys.rs` | `keys.bin`, one key for each page and fact. A purge erases a key, and every copy of the rows becomes unreadable for that page |
| `backup.rs` | Copies of the keys, backups, restores, and replacing damaged keys |

## Who may read

`Snapshot::read_page`, `read_body`, `read_chunks` and `read_versions` ask `may_read`. `Newest::readable` gives search the set of pages a caller may read. An older version is read by who may read the page, and could if the page were still as it was then, also when the page no longer says what it was made from. An importer that puts in older versions and doesn't say what they were made from leaves those that may have an origin closed to everybody but the local command line.

`Snapshot::unchecked` asks nobody. It is for importing, building indexes and tests. **Facts, links, timeline entries and takes have no checked read yet, so nothing may serve them from here.**

**A purge never opens what was made from the page.** While such a page is there, or is deleted and could be restored, the purged one leaves a small access record under its number:

- **It holds** who could read it, the rules that were over it, the numbers of the pages it is kept for, and keyed hashes of its names and of the names it was made from. No text, title, path or source.
- **It only closes.** It never lets anyone read a page that would be closed without it. So an event whose meeting is purged is closed, as one whose meeting is missing is.
- **Nobody reads it,** the owner included, and no answer, search, link, count or error shows it. The purge itself answers `"access_record_left": true`, and not which pages need it.
- **It stays as long as a page names the purged one in any way,** in a field or by a link.
- **It goes with the last page that needs it.** After that nothing says the page was there, so other text saved under an old name is a new page.
- **It keeps the folder rules as they were at the purge.** If you tighten a folder's rule after a page in it was purged, the pages made from that page don't become stricter. Restrict those pages yourself, with a `readable_by` or a rule over them. **Until this is fixed, don't keep a brain here that anybody besides its owner reads.**
- **Backups of the rows carry it.** Without it a restored brain would open those pages.

**A save says who asks for it,** with `Change::By`. If that member couldn't read a purged page, naming it as an origin does nothing: they can't tell that it was there. Where a page made from it was before, or the owner is saving, the new page is closed to everybody but its writer. That writer gets in only while the page holds nobody else's words. A rename, a deletion and restore, or a tag set by the brain itself changes none of this.

**A name may have belonged to several pages:** a live one, renamed or deleted ones, a purged one. What is made from that name is open only to who may read all of them, so nobody has to guess which one was meant. **So a page can stay closed because a purged page once had the name it was made from.** Renaming the live page and saving again with its new name opens it.

The rules are held to shipped GBrain. `tests/data/access-cases.json` has random brains with the answers of the shipped `remoteCallerAccess` and `privatePagesFilterForCaller`, and `tests/access-cases.ts` writes it.

## Keys, backups and purges

**Losing every copy of `keys.bin` loses the brain.** The rows can't be read without it, and nothing can make it again.

**An old copy of `keys.bin` undoes purges.** So each copy is known to the brain by its path, updated in place, and never kept as history.

1. **Keep a copy somewhere else.** `Store::add_key_copy(path)` makes one and keeps it current at every checkpoint, purge and backup. Use another disk or another machine's folder, never a place that keeps old versions: no synced folder with history, no Git repository, no snapshotted volume. A place inside the brain's folder and a link to the brain's own keys are refused, and one on the same disk is warned about.
2. **Back up the rows** with `Store::backup(path)`, as often as you like, into a folder of their own. It refuses the brain's own folder, any folder that holds a `keys.bin`, and to go on without a current copy of the keys. A copy of `records.redb` alone is not a backup.
3. **Restore** with `backup::restore(rows, keys, folder)`. It opens every row before it reports success. Pages purged since the rows were copied stay purged. Those rows don't say who could read them at the end, so nobody reads what was made from them, and the result lists those pages: save each with the readers it should have and without the purged origin. If a member saves a page that names one of them, only that member reads it. Keys older than those of a known copy it can reach are refused. If it can't reach one and the keys are no newer than the rows, it warns that they may be an old copy. A restored brain has no copies of its keys yet: add one. It never shares one with the brain it came from, because both give out the same numbers with different keys.
4. **If `keys.bin` is lost or damaged,** the brain doesn't start and says so. `backup::put_keys_back(folder, copy)` puts a copy in place and checks it before it destroys the damaged file.
5. **If a copy is lost for good,** `forget_key_copy` and then `add_key_copy` somewhere else.

**What a purge promises:** the content is unreadable in every known copy. The page is hidden and its key erased at once. Until every known copy has followed, the answer says `"finished": false` and names the copies that are missing. Asking again after a restart gives the answer as it is then.

| Copy | After a purge |
|---|---|
| The brain's own files, freed disk pages, the log | Unreadable at once |
| Every backup of the rows, however old | Unreadable once the known copies of the keys have followed |
| A known copy of the keys that is away | Still opens the page. The purge stays unfinished and names it |
| A damaged `keys.bin` set aside while it is replaced, and `.part` files a crash left | Overwritten and removed by the next start, copy or restore in the same place |
| **A brain restored from a backup** | **A separate brain with its own keys. Purge there too** |
| **Copies of the keys nobody told the brain about** | **Not reached.** A backup warns about those it finds in the folders it uses |
| **Disk, volume and virtual machine snapshots** | **Not reached.** They hold the keys and the rows as they were |
| **Exported Markdown, Git repositories, and anything already sent elsewhere** | **Not reached.** They were never encrypted with these keys |
| **Spare blocks of an SSD, and filesystems that journal data** | **May keep the 32 bytes of the key** until the space is used again |

A purge is not physical erasure, and nothing should call it that. It leaves the access record described above, and a keyed hash of the purged text, so the same text can't be saved again. Rows restored from before the purge don't have that hash, so there it can.

## Tests

`cargo test --release -p gbrain-records`. They stop the store at every write, with whole, cut and half-lost writes, take away unsynced writes as a power loss does, and kill a real process. `KILLS=400` kills it more often. `DEPTH=4` tries longer orders of purging, deleting, restoring and saving again. `CASES=<file>` compares more brains written by `tests/access-cases.ts`.
