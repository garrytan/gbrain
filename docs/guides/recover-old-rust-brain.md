# Recover a brain of the first Rust engine

gbrain once had an experimental Rust engine, chosen with `"engine": "rust"` in `.gbrain/config.json`. It is retired. If a
brain of yours still uses it, `scripts/recover-rust-brain.ts` exports everything in it to files you can read.

Most people never had one. A Postgres or PGLite brain needs nothing from this page, even if you once ran
`gbrain engine shadow`: that kept a second copy beside your brain, and your brain itself is unchanged.

## Ask your agent

> My gbrain config names the retired Rust engine. Follow docs/guides/recover-old-rust-brain.md in the gbrain repository:
> export the brain to a new folder, tell me what the manifest says was exported and what was not readable, and ask me before
> you import anything or save any fact again. Do not delete or change the old brain folder.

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
| `pages/<source>/` | Live pages the brain proves others could read, as Markdown | Yes |
| `owner-only-pages/<source>/` | Live pages that were private, or that nothing proves were not | Yes, after a look, see below |
| `deleted-pages/<source>/` | Pages that had been deleted | Yes, but that brings them back |
| `owner-only-deleted-pages/<source>/` | Deleted pages of the same two kinds | Yes, after a look, but that brings them back |
| `records/<type>.jsonl` | Every record of the brain, one JSON object per line | No, for reading only |
| `<folder>/_by-id/<source>/` | Pages of that folder that `gbrain import` would skip or save under another name, or that not every computer can store under their own name | One at a time, see below |
| `backup-files/` | For a backup: the other files it held, such as the notes folder | Copy them where you want them |
| `manifest.json` | Counts per record type, what was unreadable, and the size and SHA-256 of every file | No |
| `README.txt` | A short version of this page | No |

Import the pages into a new brain:

```bash
gbrain init --pglite
gbrain import ~/old-brain-export/pages/default --source default
```

Add `--no-embed` to each import if the brain has no embedding key. The import should end with `0 pages skipped`. If it skips any, it
names each one and says why.

If `pages/` holds other folders, each one except `_by-id` is a source. Register it before you import it, and name it with
`--source` every time. Without that, pages can go into another source, where one with the same name is skipped or replaced:

```bash
gbrain sources add work --path ~/old-brain-export/pages/work --force
gbrain import ~/old-brain-export/pages/work --source work
```

### Pages in `owner-only-pages/`

The script puts a page in `pages/` only when the brain proves that people you share it with could read all of it:

- Someone wrote or imported the page, and nothing in the brain says that it, or a fact, take or timeline entry on it, was made from
  something else.
- Its source is open to others, with no folder rules and no notes from guests.
- The page is not marked private, and its tables hold no private or withdrawn fact and no take.

Every other page goes to `owner-only-pages/`, so many pages there were never private. For example, most pages about people and most
pages gbrain wrote by itself end up there. Nothing is lost: `manifest.json` counts them under `pages.unproven`, and in
`records/pages.jsonl` they have `"owner_only": "unknown"`. The pages known to be private have `"owner_only": true`.

A page in `pages/` can still link to a private page by name. The link was part of the page's text, so it stays.

`gbrain import` does not know which folder a page came from. If nobody else reads the new brain, import the folder as it is. If
someone does, look at each page first, and add the line `visibility: private` to the frontmatter of every page they must not see:

```bash
gbrain import ~/old-brain-export/owner-only-pages/default --source default
```

For another source, register it first, as above.

A fact that was withdrawn in the brain can still be in a page's facts table. The script strikes it through in the Markdown, or leaves
it out if it was purged, so that the import does not bring it back. `manifest.json` lists those pages under `withdrawn_facts_struck`,
and `records/pages.jsonl` has their text as it was stored.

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
- **The text is not allowed**, for example a facts table that is not closed. Correct the file at the place the message names.
- **The page already exists.** Pick another name. Do not force the write: it would replace that page.

If the answer has a `duplicate_revision`, the new brain already has a page with the same `id:` line, title and text, and
no second page was saved. Change or remove the `id:` line if you want both.

An import carries over a page's text, title, type, tags, timeline and frontmatter. These come out only as JSON, because
gbrain has no import for them: facts, takes, link context, open loops and the reasons they were closed, raw data, the
ingest log, jobs, settings, page versions and access rules. Give the files to your agent, or read them yourself, and save
again what still matters.

Before you do, look at two labels on each line:

- `status` on a fact or a take. Save it again as current only when this says `active`. `withdrawn_or_expired` means it was withdrawn,
  replaced, past its end date or from a deleted page. `inactive` means the take had been replaced or closed. `unconfirmed` means the
  script could not tell, because a page it names or something it was made from is gone or no longer current; check it yourself.
  `status_reason` says why.
- `owner_only` on every line. `true` means people you share the brain with could not see the record: it, its source or something it was
  made from was private. `false` means the brain proves they could, and only a page can have it. Everything else says `"unknown"`. Treat
  `true` and `"unknown"` as private until you have read the record.

The labels come from the marks, the source settings and the lineage saved in the brain, including source settings a restore kept aside.

If you had limited folders to some members, those rules come out only as JSON (`access_folder_rules.jsonl` and the files beside
it). Set them again before anyone else can read the new brain. Pages under `memory/members/` belong to one member each.

A shadow copy does not say reliably which pages were owner-only. For one, the manifest says `"owner_only_unknown": true`, every
record is labelled owner-only and every live page is in `owner-only-pages/`. Your Postgres or PGLite brain has the right marks.

## The JSON files

Each line of `records/<type>.jsonl` holds:

- `record`: the record exactly as the engine stored it, with every field and id. A record whose fields are all in its key
  has `null` here.
- `kind`, `key_hex` and, when the key is text, `key_parts`: the record type and its key.
- Labels worked out from other records: `status`, `status_reason`, `owner_only`, and for each page the
  record names by id its slug and whether it was deleted, such as `page_slug`, `from_slug` or `to_deleted`.

Records point at each other by the ids inside `record`, such as `page_id`, `fact_id` or `source_id`. Times that end in `_us`
are microseconds since 1970. An attachment appears in `files.jsonl` with its name, storage path and hash; the engine never
held the file itself. `index-entries.jsonl` holds lookup entries, counters and vectors, which only repeat the records.
`unreadable.jsonl` is there only when something could not be read, and holds its key and value as they were stored.

`export_version` in the manifest is the version of this layout, now 1.

Login secrets are blanked: token and client secret hashes, authorization codes and local writer credentials. They only
worked on the old server. The manifest counts them under `secrets_omitted`. Entries of the gbrain secret store are exported
still encrypted. Settings are exported as they are, so `config.jsonl` can hold a key you once saved there.

## If the export fails

- `corrupt`: part of the record file is damaged. Try a backup of the brain.
- `store_in_use`: something wrote to the brain during the copy. Stop it and run the script again.
- `unknown_format`: the script does not know this store format. One release, v0.60.766.0, wrote format 5, but only for shadow
  copies, so your Postgres or PGLite brain still has everything. Any other format came from an unreleased build; use that build.
- `output_exists`: the output folder, or one with `.partial` added to its name, is already there. Name a new folder, or delete the
  `.partial` one if no export is running.

The engine's full source stays in this repository under the tag `archive/legacy-rust-engine`, and v0.60.881.0 is a release
that can still open such a brain:

```bash
bun install -g github:garrytan/gbrain#v0.60.881.0
gbrain engine install rust
```

To read a backup of a Rust brain, run the script on the backup file. There is no need to restore it first.
