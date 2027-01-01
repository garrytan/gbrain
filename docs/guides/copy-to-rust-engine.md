# Copy a Postgres brain into the new Rust engine

> **This is a copy, not a moved brain.** You can search it, open and change its pages and save facts in it, and nothing you change there
> reaches the Postgres brain. Keep that one, and keep saving there. To go on with the new one, and be able to return, [move the brain](move-to-rust-engine.md).

`gbrain engine copy` reads a whole Postgres brain, writes it into a new folder of the [opt-in Rust engine](../reference/engines-internals.md#the-rust-next-engine-a-preview),
and then compares both sides, row by row. It is for trying the new engine on what you really have. Postgres stays your engine, and the
command changes nothing in it: it reads in one read-only transaction.

## Do it

1. The engine needs Git 2.40 or newer (`git --version`). Debian 12 and Ubuntu 22.04 come with an older one. The first command that needs the engine's program fetches it (`gbrain engine install rust-next` does only that), for [Mac and Linux](rust-engine.md#the-engines-program). To use one that you built, see [the reference](../reference/engines-internals.md#the-rust-next-engine-a-preview).

2. Copy, where `~/.gbrain/config.json` names the Postgres brain. The folder is new, and only you can open it. It holds your whole brain, private pages included, so
   treat it like the brain itself.

   ```bash
   gbrain engine copy --to ~/brain-copy
   ```

3. Read the end. `Everything is there.` and exit code 0 mean that every row is the same on both sides. Exit code 1 means that something
   differs or that the command failed. The rows that differ are named, private marks first.

To use the copy, give it a home of its own (`GBRAIN_HOME=/somewhere/else`) with a `config.json` as in
[the preview's reference](../reference/engines-internals.md#the-rust-next-engine-a-preview), and `database_path` set to the folder. Leave the config of your real brain alone.

## Use it

With that home, `gbrain query`, `search`, `recall`, `get`, `put`, `edit`, `delete`, `restore`, `remember` and `forget` work on the copy, and `gbrain serve` gives an agent the same.
[What this engine has and what it doesn't](../reference/engines-internals.md#the-rust-next-engine-a-preview) is the same for every brain on it, with these differences in a copy:

- **Every page is a Markdown file** in the copy's own Git repositories, one for each source, in the folder's `files`. They push nowhere, and their history begins with the copy: the older versions
  that Postgres had are kept in the copy, for the owner to see that nothing is missing, and not in Git.
- **A private page stays out of Git,** as on every brain of this engine: its file is in the folder, and no commit has it. That is so in every source, also in one that belongs to one person, and it's so for what you mark private later.
- **An open page's file has only what everybody who reads the page may see.** A private fact, or a take that somebody holds, is kept beside the page. `get` tells the owner when there is something.
  An open page's text never shows it.
- **Changing a page keeps its facts, takes, links and timeline entries** as they came from Postgres, unless the change is to one of them. A link in a line you change is read again, and this
  engine may then call it a plain mention where Postgres knew more, such as `works_at`. The changed page gets new passages, which need new embeddings from the model in the
  config. Until it has them, words alone find it.
- **A fact that no file has can be forgotten and put right like any other,** with `forget`, `correct`, or `remember` and `replaces`: a fact on no page, one kept beside its page, and one on a page without a file.
  A forgotten one is gone from the copy, and its words are refused from then on. One that was replaced ends, and what took its place goes into a file, as every new fact does. A move back with `gbrain engine back` takes both along. If a page in Postgres still has a replaced fact in its own text, the row is struck there. On a deleted page, or one whose file is in your Git repository, it isn't: the command names the fact and says what to do.
  A private fact is replaced only by a private one, as everywhere on this engine: `correct` sees to that, and `remember` needs `visibility: private`.
  If the page without a file has the words in its text too, they stay there, and `forget` says so. What you put right about such a page stands on `memory/unattributed` or a private page; if no table can name the page (`people/müller`), only the fact's own words say whom it's about, and the answer says that.
- **A page that has no file can be found and read, but not changed.** The end of the copy counts them and says why: a name that can't be a file's name (`people/müller`, `calendar:event-1`), fields that can't be written as they are, or a broken facts or takes table in an open page.
- **To back up a copy,** use `gbrain engine backup`, as for [any brain on this engine](rust-engine-backups.md). The engine can't make `records.redb` again from the repositories, because they don't have everything that came from Postgres.
- **A page that was deleted in Postgres** can't be restored in the copy. Its name is free there. If its file was in a Git repository of yours, `gbrain restore` brings back what the last commit of it says, which can be older than what you deleted. In Postgres it still says all.
- **`gbrain pages move` takes along all that came with a page:** its facts, takes, links, entries and older versions, also those that no file has. If only the brain's owner could read
  the source it leaves, because the source isn't federated or is somebody's private one, the page is marked private unless you add `--open`. Its older versions and all facts, takes, links and entries that its file doesn't have, or that say more than it does, stay private with `--open` too. Git takes the page before the command answers. If it can't, because of another file of that name in the new source's folder or a merge that isn't finished there, nothing moves.

## What it can't bring over

Nothing is dropped without a word. The copy holds pages with all their versions, links, timelines, takes, facts, sources, members, names and embeddings. What the engine has no field for
stays beside its page, fact or source as the row it was, for the brain's owner only.

- **Kinds the engine can't hold yet**, such as tasks, attached files, sign-ins or shared skills. The few skills that gbrain
  itself put into the brain don't count, nor does its empty list of episodes. If your brain has any of these kinds, the command stops before it writes, and names each kind
  with its number of rows. To copy the rest, name them: `--leave-out tasks,connections`.
- **Tables that gbrain didn't make**, such as those of another program in the same database. The command stops and names each one. With `--leave-out other-tables` they stay where they are, and the end lists them.
- **Pages, folders or members limited to certain readers.** Such a brain is refused, because the copy knows open pages and private ones, nothing between. With `--limited-as-private` it is copied, and
  what is limited becomes private there: only the brain's owner reads such a page, what was made from it, and its facts. A member who reads only pages that name him is disabled in the copy. The folder rules are kept for the owner,
  and a page that is saved into such a folder later is private too. In Postgres nothing changes. A folder that is being closed right now, or an unfinished handover, is always refused.
  So is a page that the brain's owner isn't among the readers of: the command names it, and [what you can do](move-to-rust-engine.md#pages-that-only-certain-readers-may-read).
- **Which sources a key of the owner reads.** In the copy all his agents read every source. If one reads only some today, the command names it, and copies once you say `--leave-out source-limits`. A source of somebody else that none of his agents reads [stops it](move-to-rust-engine.md#what-your-agents-read-there).
- **Logs, jobs, caches and settings.** Only Postgres needs them. The end lists them by name, and gives the search settings that the copy knows too, such as the search mode and the reranker, as `gbrain config set` commands to run with the copy's home. Without them a reranker you turned off is on in the copy once its key is there.

Some things are different in the copy, and the end counts them where there are any. None of them shows anybody more than Postgres does:

- Embeddings are stored in half precision, as the engine always does. The comparison allows for that rounding and nothing more.
- What Postgres shows nobody, not even the owner, no search in the copy finds either: a page or fact that waits to be made again because something it was made from was purged,
  a fact that was forgotten or comes from a deleted or quarantined page, a passage of an older text, and what came from outside if `trust.read_policy` is `filter`. The rows are kept
  whole. Such a page counts as deleted in the copy, with all that is saved about it, and such a fact doesn't say which one took its place.
- Whoever a source is shared with reads what is open in it, as in Postgres. What is private there is for the brain's owner alone, whether it came with the copy or was saved later.
- A source that isn't federated, is private or is archived is only for the brain's owner in the copy. In one that is `owner_only`, every page and fact is marked private, also those saved there later, so none of it is in a commit.
- A passage that search in Postgres shows others only in part, or not at all, is searched without the hidden part. The whole text is kept beside its page for the owner,
  and the page is still found by its title.
- Why a version was replaced isn't shown in the copy if the version after it is private or gone. It is kept beside the version for the owner.
- A timeline entry or take from a private page, and a take that somebody holds (its holder isn't `world`), is kept beside its page for the owner and isn't found by a search.

## If it stops, or the brain changes

Run the same command again. It goes on after the last saved row and compares everything at the end. If somebody saved to the Postgres brain in between, it says so and
wants an empty folder.

`gbrain engine compare --to ~/brain-copy` does the comparison again later. A Postgres brain that has changed since the copy shows as different: there is no
sync between the two. So does a copy in which you have changed something: the pages you changed are the ones it names. `--json` answers in JSON, for both commands.
The result is also in the file `compared` in the copy's folder: a comparison of a big brain takes hours, and there it is whatever happens to the command that shows it.

If the disk gets full, it stops with `disk_full` while 256 MB are still free, because your Postgres brain may be on the same disk. It says how much it needs to go on. Make room and run the same command again, or delete the folder.

To undo it, delete the folder. Nothing else was changed.
