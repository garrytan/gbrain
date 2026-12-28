# Copy a Postgres brain into the new Rust engine

> **This copy can only be searched.** Its pages can't be opened by name or changed. It is not a moved brain: keep the Postgres brain, and keep
> saving there.

`gbrain engine copy` reads a whole Postgres brain, writes it into a new folder of the [opt-in Rust engine](../reference/engines-internals.md#the-rust-next-engine-a-preview),
and then compares both sides, row by row. It is for trying the new engine's search on what you really have. Postgres stays your engine, and the
command changes nothing in it: it reads in one read-only transaction.

## Do it

1. Build the program from a checkout of this repository, of the same release as your `gbrain`:

   ```bash
   cargo build --release --locked --manifest-path rust-next/stage1-integrated/Cargo.toml -p gbrain-query --bin gbrain-engine
   export GBRAIN_RUST_NEXT_BIN="$PWD/rust-next/stage1-integrated/target/release/gbrain-engine"
   ```

2. Copy, where `~/.gbrain/config.json` names the Postgres brain. The folder is new, and only you can open it. It holds your whole brain, private pages included, so
   treat it like the brain itself.

   ```bash
   gbrain engine copy --to ~/brain-copy
   ```

3. Read the end. `Everything is there.` and exit code 0 mean that every row is the same on both sides. Exit code 1 means that something
   differs or that the command failed. The rows that differ are named, private marks first.

To search the copy, give it a home of its own (`GBRAIN_HOME=/somewhere/else`) with a `config.json` as in
[the preview's reference](../reference/engines-internals.md#the-rust-next-engine-a-preview), and `database_path` set to the folder. Leave the config of your real brain alone.

## What it can't bring over

Nothing is dropped without a word. The copy holds pages with all their versions, links, timelines, takes, facts, sources, members, names and embeddings. What the engine has no field for
stays beside its page, fact or source as the row it was, for the brain's owner only.

- **Kinds the engine can't hold yet**, such as tasks, attached files, sign-ins or shared skills. Every brain that `gbrain init` made has a few shared skills of gbrain's own, so most
  brains need `--leave-out skills` at least. If your brain has any of these kinds, the command stops before it writes, and names each kind
  with its number of rows. To copy the rest, name them: `--leave-out tasks,connections`.
- **Pages, folders or members limited to certain readers.** Such a brain is always refused, because the copy would show those pages to more people.
- **Logs, jobs, caches and settings.** Only Postgres needs them. The end lists them by name.

Some things are different in the copy, and the end counts them where there are any. None of them shows anybody more than Postgres does:

- Embeddings are stored in half precision, as the engine always does. The comparison allows for that rounding and nothing more.
- What Postgres shows nobody, not even the owner, no search in the copy finds either: a page or fact that waits to be made again because something it was made from was purged,
  a fact that was forgotten or comes from a deleted or quarantined page, a passage of an older text, and what came from outside if `trust.read_policy` is `filter`. The rows are kept
  whole. Such a page counts as deleted in the copy, with all that is saved about it, and such a fact doesn't say which one took its place.
- A source that belongs to somebody other than the brain's owner, and is private or has anything in it that Postgres doesn't show him, is only for the brain's owner in the copy. In the new engine a source's
  own person reads what is private there. In Postgres he doesn't.
- A passage that search in Postgres shows others only in part, or not at all, is searched without the hidden part. The whole text is kept beside its page for the owner,
  and the page is still found by its title.
- Why a version was replaced isn't shown in the copy if the version after it is private or gone. It is kept beside the version for the owner.
- A timeline entry or take from a private page, and a take that somebody holds (its holder isn't `world`), is kept beside its page for the owner and isn't found by a search.

## If it stops, or the brain changes

Run the same command again. It goes on after the last saved row and compares everything at the end. If somebody saved to the Postgres brain in between, it says so and
wants an empty folder.

`gbrain engine compare --to ~/brain-copy` does the comparison again later. A Postgres brain that has changed since the copy shows as different: there is no
sync between the two. `--json` answers in JSON, for both commands.

To undo it, delete the folder. Nothing else was changed.
