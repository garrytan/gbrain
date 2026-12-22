# Recover a brain of the first Rust engine

gbrain once had an experimental Rust engine, chosen with `"engine": "rust"` in `.gbrain/config.json`. It is retired. If a
brain of yours still uses it, `scripts/recover-rust-brain.ts` exports everything in it to files you can read.

Most people never had one. A Postgres or PGLite brain needs nothing from this page, even if you once ran
`gbrain engine shadow`: that kept a second copy beside your brain, and your brain itself is unchanged.

## Ask your agent

> My gbrain config names the retired Rust engine. Follow docs/guides/recover-old-rust-brain.md in the gbrain repository:
> export the brain to a new folder, tell me what the manifest says was exported, left out and not readable, and ask me before
> you import anything. Save a fact or take again only after I confirm that one, never in bulk. Do not delete or change the old
> brain folder.

## Export it

1. Stop every gbrain process that uses the brain.
2. Find it. It is the folder named by `database_path` in `.gbrain/config.json`, usually `~/.gbrain/brain.rust`, and it holds
   the files `FORMAT` and `records.redb`. A backup file that `gbrain backup create` made from such a brain works too.
3. Run the script from a checkout of this repository:

   ```bash
   git clone https://github.com/garrytan/gbrain && cd gbrain && bun install
   bun scripts/recover-rust-brain.ts ~/.gbrain/brain.rust --to ~/old-brain-export
   ```

The script needs no old gbrain and downloads nothing. It works on every platform Bun runs on. It copies the record file,
checks the checksum of every part, and reads the copy. It never writes to the old brain. Only you can read the output
folder. The export needs free space for that copy and for the text itself, and a brain of any size works.

| Exit code | Meaning |
|---|---|
| 0 | Every record was exported. |
| 1 | Nothing was exported, and no output is left. The reason is printed. |
| 2 | The command was not understood. |
| 4 | Everything readable was exported, but something was not readable. `manifest.json` names it and says `"complete": false`. Keep the old brain. |

## What you get

| Path | What it holds | Can gbrain import it? |
|---|---|---|
| `pages/<source>/` | Live pages, as Markdown. Each one is marked private. In an export of a backup or another older state, this folder is called `pages-to-check/` | Yes, but [look through `pages-to-check/` first](#look-first-pages-to-check) |
| `deleted-pages/<source>/` | Pages that had been deleted, marked private as well | Yes, but that brings them back |
| `hidden-pages/<source>/` | Pages that were not deleted but that the old brain no longer showed, marked private as well. `manifest.json` gives each one's reason under `hidden_pages`: its source was archived, or a purge held it back | Yes, but that shows them again |
| `pages-with-tables.jsonl` | The text, as it was stored, of each page that had a table of facts or takes | No, see [below](#facts-and-takes) |
| `records/<type>.jsonl` | Every record of the brain, one JSON object per line | No, for reading only |
| `<folder>/_by-id/<source>/` | Pages of that folder that `gbrain import` would skip or save under another name, or that not every computer can store under their own name | One at a time, see below |
| `backup-files/` | For a backup: the other files it held, such as the notes folder. They are not marked private | Copy them where you want them, but [look first](#look-first-pages-to-check): what was removed later is still in them |
| `manifest.json` | Counts per record type, what was unreadable, and the size and SHA-256 of every file | No |
| `README.txt` | A short version of this page | No |

If the export has a folder `pages-to-check/`, [read this first](#look-first-pages-to-check). Then import the pages into a new brain. Make it first, all in one terminal, and keep that terminal for the rest of this page:

```bash
unset GBRAIN_DATABASE_URL DATABASE_URL
export GBRAIN_BRAIN_ID=host
test ! -e ~/.gbrain/recovered.pglite && gbrain init --pglite --path ~/.gbrain/recovered.pglite && gbrain stats
```

If this prints nothing, that folder is already there: name another one in both places. The first lines make sure that the commands go to
the new brain, and not to another database or a mounted brain. From then on your config names the new brain.

**Go on only if the last command says `Pages:` and 0.** Otherwise it is a brain that has pages, and an import would replace every page
there that has the same name. Then import:

```bash
gbrain import ~/old-brain-export/pages/default --source default
```

Add `--no-embed` to each import if the brain has no embedding key. The import should end with `0 pages skipped`. If it skips any, it
names each one and says why. Your agent finds none of the pages yet: see [below](#let-your-agent-read-the-pages).

If `pages/` holds other folders, each one except `_by-id` is a source. Its folder can be empty, when all of its pages are in
`_by-id/`. Register it before you import it or save one of its pages, and name it with `--source` every time. Without that, pages can go into another source, where one with the same name is skipped or replaced:

```bash
gbrain sources add work --path ~/old-brain-export/pages/work --force
gbrain import ~/old-brain-export/pages/work --source work
```

### Look first: `pages-to-check/`

Some exports are not the brain as it was at the end, but an older state of it. What was deleted, purged or withdrawn after that is
still in them, and the script cannot know about it. An import would bring it back. So the live pages are then in `pages-to-check/` and
not in `pages/`. The script says why, and `manifest.json` has it under `check_first`:

- **A backup** is the brain as it was on one day. The day is in `manifest.json` as `backup_made_at`.
- **The newest save is damaged**, so the script read the one before it.
- **A shadow copy** is what `gbrain engine shadow` kept beside a Postgres or PGLite brain. If you still have that brain, use it, and
  import nothing from the copy.

What to do:

1. If the old `.gbrain` folder is still there, look in its file `purge-events.jsonl`. It has a line for each purge, with the time
   (`recorded_at`) and, when a whole page was purged, its name (`slug`). It does not list ordinary deletions or withdrawn facts.
2. Look through `pages-to-check/`. Delete each page you had removed, and take out any text you had removed from a page.
3. Rename the folder to `pages`, and go on with the commands above. Where `manifest.json` names a file in `pages-to-check/`, it is then
   in `pages/`:

   ```bash
   mv ~/old-brain-export/pages-to-check ~/old-brain-export/pages
   ```

A fact withdrawn after that time has the status `unknown` in `records/facts.jsonl`. The JSON files still hold the pages you removed, and
so do the notes in `backup-files/`: check those too before you use that folder as a source. If you copied the brain folder by hand some
time ago, all of this is true for that copy as well, but the script cannot tell.

### Pages the old brain did not trust

An import treats every page as your own text. The old brain could have marked a page as someone else's, for example a mail or a saved
web page, or held it back because its text gives orders to an agent. If only the old record has that mark, it is not in the Markdown.
This lists those pages:

```bash
grep -E '"trust_tier":"(external_untrusted|unknown|agent_written|tool_observed)"|"quarantine":' ~/old-brain-export/records/pages.jsonl
```

Before you import, add the line's own `trust_tier`, for example `trust_tier: external_untrusted`, between the two `---` of the page's
file, unless it has such a line already. Move a page with `quarantine` out of the folder unless you have read it and want it.

### Let your agent read the pages

The script does not work out who could read a page in the old brain. So each Markdown page has `visibility: private`, and after the
import only you can read it: with the `gbrain` command, or with an agent the brain knows is yours. A new brain does not know that yet.
Until you name its owner, your agent finds none of these pages, and the brain looks empty to it. Name yourself, with any short id in
place of `me`, and connect your agent as that person:

```bash
gbrain access member add me
gbrain access owner set me
gbrain setup claude-code --stdio-member me
```

For Codex, write `codex` in place of `claude-code`. Then start a new session. For other agents, see
[who the owner is](access-designations.md).

### Let others read pages

The line `visibility: private` keeps a page from every agent that is not yours, unless this brain is set to show private pages to all
of them. A new brain is not. Before you connect anyone else, check that `gbrain config get search.remote_private_pages` has no value
and that `GBRAIN_REMOTE_PRIVATE_PAGES` is not set where the server runs. A connection made with `--private-pages granted-sources` can
read private pages too, so do not give that to anyone else.

Do this only for pages you have looked at. The line `visibility: private` is on every page, also on those that were private in the old
brain, and the script does not tell them apart. `records/pages.jsonl` has each page's own frontmatter as it was, and `sources.jsonl`
next to it has the settings of its source, such as `owner_only`. A page can also be private because of where its text came from, and
then neither file says so.

For one page, delete the line `visibility: private` from its file. For a folder in which you have looked at every page, delete it from
all of them, then import again. Only the changed pages are saved:

```bash
find ~/old-brain-export/pages/default/recipes -name '*.md' -exec perl -i -ne 'print unless /^visibility: private$/ && !$seen{$ARGV}++' {} +
gbrain import ~/old-brain-export/pages/default --source default
```

Some pages name their own readers in a `readable_by:` line. That line is still there. Without the line `visibility: private` it works
as before: only the people it names can read the page, once they are members of the new brain (`gbrain access member add`). Your own
agent cannot read such a page either, unless it names you or you run `gbrain access owner reads-restricted on`.

If you had limited folders to some members, those rules come out only as JSON (`access_folder_rules.jsonl` and the files beside
it). Set them again before you let others read those folders. Pages under `memory/members/` belong to one member each.

### Facts and takes

A page can hold a table of facts or takes, between lines such as `<!--- gbrain:facts:begin -->` and `<!--- gbrain:facts:end -->`. The
script leaves these tables out of the Markdown. A row in one can have been withdrawn, replaced or purged without a mark in the table,
and an import would make it current again. So no fact or take comes into the new brain by itself.

Each such page says so at the top of its text. `manifest.json` lists the pages under `tables_left_out`, each with how many
rows it lost, and counts them under `tables_left_out_total`. `pages-with-tables.jsonl` has their full text as it was stored. More
than the table can be missing from the Markdown. When the first and last lines of the tables do not pair up, all text between them is
left out, or all text to the start or end of the page. The same goes for a page that only mentions such a line. Look at the listed
pages, and copy back what you want to keep.

Every fact and take is also a line in `records/facts.jsonl` or `records/takes.jsonl`. Have your agent go through them with you, and
save one again only after you confirm that it is still true. It must not save them in bulk: that would bring back what you had withdrawn.
When you are done with a page, you can delete the line that starts with `> The facts and takes in the tables of this page`. Delete only
that one: the lines above it, between the two `---`, keep the page private.

The `status` on each line helps:

- `withdrawn_or_expired`: the fact was withdrawn, replaced, held back by a purge, or is past its end date. `status_reason` says why, but it
  does not tell a withdrawn fact from a replaced one.
- `inactive`: the take had been replaced, closed, or held back by a purge.
- `unknown`: nothing on the record says that it ended. That does not mean it is still true: the page or the note it came from can be
  gone, or the page can be one the old brain no longer showed (see `hidden_pages` in `manifest.json`). The script does not work this
  out, so check it yourself.

### Pages in `_by-id/`

`_by-id/` holds each page `gbrain import` would not take under its own name. The script asks the import's own checks. Most often
the name has a colon, is in a folder named `build` or `skills`, or differs from another page only in upper and lower case.
`manifest.json` lists each one under `pages_by_id`, with its file and its name, the slug. Save them one at a time:

```bash
gbrain put 'notes/q3:plan' --source work < ~/old-brain-export/pages/_by-id/work/12.md
```

If `gbrain put` refuses the page, it says why:

- **The slug is not allowed.** Pick a new one, and change the `slug:` line in the file to match. A new slug cannot have a space,
  a sign such as `?`, `#`, `&` or `'`, an emoji, two hyphens in a row (`--`), or an ending of `.md` or `.mdx`. No part of it can
  start with `-` or `.`, end with `-`, be a name Windows keeps for itself (`aux`, `con`, `nul`), or be longer than about 235 bytes.
  `skillpack.json` and everything in a top-level `skills/` folder belong to shared skills. Capital letters are saved in lower case.
- **The text is not allowed**, for example a table of links that is not closed. Correct the file at the place the message names.
- **The page already exists.** Pick another name. Do not force the write: it would replace that page.

If the answer has a `duplicate_revision`, the new brain already has a page with the same `id:` line, title and text, and
no second page was saved. Change or remove the `id:` line if you want both.

An import carries over a page's text, title, type, tags, timeline and frontmatter. A number in the frontmatter that gbrain would
round, such as an account number of 16 digits or more, is written as text so that it keeps every digit. If a page's text has a line that
gbrain reads as the start of the timeline, such as `<!-- timeline -->`, the import puts what follows it in the timeline. Nothing is lost,
and `manifest.json` lists such pages under `text_read_as_timeline`. Blank space at the start and end of a page's text is dropped, and a
page without a title gets one from its first heading or its name. `records/pages.jsonl` has both as they were.

These come out only as JSON, because gbrain has no import for them: facts, takes, link context, open loops and the reasons they were
closed, raw data, the ingest log, jobs, settings, page versions and access rules. Give the files to your agent, or read them yourself,
and save again what still matters.

The JSON files do not say who could read a record. Treat all of them as private.

## The JSON files

Each line of `records/<type>.jsonl` holds:

- `record`: the record exactly as the engine stored it, with every field and id. A record whose fields are all in its key
  has `null` here. A long page can be stored in parts: its text is then `null` in `pages.jsonl` and in pieces in the
  `page_body_*.jsonl` files. Its Markdown file has the text put together.
- `kind`, `key_hex` and, when the key is text, `key_parts`: the record type and its key.
- Labels: `status` on pages, facts and takes, with a `status_reason` on some pages and facts, and for each page the record names by id its slug and
  whether it was deleted, such as `page_slug`, `from_slug` or `to_deleted`.

Records point at each other by the ids inside `record`, such as `page_id`, `fact_id` or `source_id`. Times that end in `_us`
are microseconds since 1970, but `-9223372036854775808` means that no date was known, as in `valid_from_us` of many facts. An attachment appears in `files.jsonl` with its name, storage path and hash; the engine never
held the file itself. `index-entries.jsonl` holds lookup entries, counters and vectors, which only repeat the records.
`unreadable.jsonl` is there only when something could not be read, and holds its key and value as they were stored.

`export_version` in the manifest is the version of this layout, now 1.

Login secrets are blanked: token and client secret hashes, authorization codes and local writer credentials. They only
worked on the old server. The manifest counts them under `secrets_omitted`. Entries of the gbrain secret store are exported
still encrypted. Settings are exported as they are, so `config.jsonl` can hold a key you once saved there.

## If the export fails

- `corrupt`: part of the record file is damaged. Try a backup of the brain, and read [what a backup can still hold](#look-first-pages-to-check).
- `not_a_store`: the folder does not have the files `FORMAT` and `records.redb`, or only one of them. If `FORMAT` is missing, the release
  below writes it again when it opens the brain. For an older shadow copy it does not: use your Postgres or PGLite brain, or a backup.
- `bad_format_file`: the file `FORMAT` is damaged. Take the one from a backup of the same brain.
- `mixed_brains`: the files `FORMAT` and `records.redb` in the folder come from two different brains. Put the two that belong together
  in one folder.
- `store_in_use`: something wrote to the brain during the copy. Stop it and run the script again.
- `unknown_format`: the script does not know this store format. One release, v0.60.766.0, wrote format 5, but only for shadow
  copies, so your Postgres or PGLite brain still has everything. Any other format came from an unreleased build; use that build.
- `EIO`, `ENOSPC` or `write_failed`: a file could not be written, for example because the disk is full. Make space, or name a folder
  on another disk, and run the script again.
- `output_exists`: the output folder, or one with `.partial` added to its name, is already there. Name a new folder, or delete the
  `.partial` one if no export is running.

The engine's full source stays in this repository under the tag `archive/legacy-rust-engine`, and v0.60.881.0 is a release
that can still open such a brain:

```bash
bun install -g github:garrytan/gbrain#v0.60.881.0
gbrain engine install rust
```

To read a backup of a Rust brain, run the script on the backup file. There is no need to restore it first, but
[look through its pages before you import them](#look-first-pages-to-check).
