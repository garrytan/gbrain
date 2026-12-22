# Recover a brain of the first Rust engine

gbrain once had an experimental Rust engine, chosen with `"engine": "rust"` in `.gbrain/config.json`. It is retired. If a
brain of yours still uses it, `scripts/recover-rust-brain.ts` exports everything in it to files you can read.

Most people never had one. A Postgres or PGLite brain needs nothing from this page, even if you once ran
`gbrain engine shadow`: that kept a second copy beside your brain, and your brain itself is unchanged.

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
folder. The export needs free space for that copy and for the text itself.

| Exit code | Meaning |
|---|---|
| 0 | Every record was exported. |
| 1 | Nothing was exported, and no output is left. The reason is printed. |
| 2 | The command was not understood. |
| 4 | Everything readable was exported, but something was not readable. `manifest.json` names it and says `"complete": false`. Keep the old brain. |

## What you get

| Path | What it holds | Can gbrain import it? |
|---|---|---|
| `pages/<source>/` | Live pages as Markdown | Yes |
| `owner-only-pages/<source>/` | Live pages that only the owner could read | Yes, but the mark is lost |
| `deleted-pages/<source>/` | Pages that had been deleted | Yes, but that brings them back |
| `records/<type>.jsonl` | Every record of the brain, one JSON object per line | No, for reading only |
| `backup-files/` | For a backup: the other files it held, such as the notes folder | Copy them where you want them |
| `manifest.json` | Counts per record type, what was unreadable, and the size and SHA-256 of every file | No |

Import the pages into a new brain:

```bash
gbrain init --pglite
gbrain import ~/old-brain-export/pages/default
```

An import carries over a page's text, title, type, tags, timeline and frontmatter. These come out only as JSON, because
gbrain has no import for them: facts, takes, link context, open loops and the reasons they were closed, raw data, the
ingest log, jobs, settings, page versions and access rules. Give the files to your agent, or read them yourself, and save
again what still matters.

Before you do, look at two labels on each line:

- `"status": "withdrawn_or_expired"` on a fact means it was withdrawn or is no longer true. Do not save it as current.
- `"owner_only": true` means people you share the brain with could not see it. The same goes for a fact whose
  `visibility` is `private`.

The label comes from the marks and source settings saved in the brain, including source settings a restore kept aside.

Some early shadow copies do not record which pages were owner-only. Then the manifest says
`"owner_only_unknown": true` and every live page is in `owner-only-pages/`.

## The JSON files

Each line of `records/<type>.jsonl` holds:

- `record`: the record exactly as the engine stored it, with every field and id. A record whose fields are all in its key
  has `null` here.
- `kind`, `key_hex` and, when the key is text, `key_parts`: the record type and its key.
- Labels worked out from other records: `status`, `page_slug`, `from_slug`, `to_slug`, `owner_only`, `page_deleted`.

Records point at each other by the ids inside `record`, such as `page_id`, `fact_id` or `source_id`. Times that end in `_us`
are microseconds since 1970. An attachment appears in `files.jsonl` with its name, storage path and hash; the engine never
held the file itself. `index-entries.jsonl` holds lookup entries, counters and vectors, which only repeat the records.

`export_version` in the manifest is the version of this layout, now 1.

Login secrets are blanked: token and client secret hashes, authorization codes and local writer credentials. They only
worked on the old server. The manifest counts them under `secrets_omitted`. Entries of the gbrain secret store are exported
still encrypted. Settings are exported as they are, so `config.jsonl` can hold a key you once saved there.

## If the export fails

- `corrupt`: part of the record file is damaged. Try a backup of the brain.
- `store_in_use`: something wrote to the brain during the copy. Stop it and run the script again.
- `unknown_format`: no released gbrain wrote this brain. Use the build that made it.

The engine's full source stays in this repository under the tag `archive/legacy-rust-engine`, and v0.60.881.0 is a release
that can still open such a brain:

```bash
bun install -g github:garrytan/gbrain#v0.60.881.0
gbrain engine install rust
```

To read a backup of a Rust brain, run the script on the backup file. There is no need to restore it first.
