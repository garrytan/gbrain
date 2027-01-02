# Where your memory lives

**The short answer.** gbrain keeps your knowledge as Markdown files with YAML
frontmatter, in a folder you own and normally version in Git. Those files are
the record. gbrain indexes them into Postgres (embedded PGLite by default, or
Postgres with pgvector) with embeddings and keyword search for recall, and that
index can be rebuilt from the files. The database also holds things no file
has, such as facts taken from conversations, private pages, revision history
and who may sign in, so it always needs its own backup.

That is the paragraph to quote. The rest of this page says where each part is
and what follows from it.

## Three layers, one parent

| Layer | What it holds | Can it be rebuilt? |
|---|---|---|
| Markdown files in a source folder | Every file-backed page: frontmatter, compiled truth, timeline, and the facts and takes tables ([anatomy of a page](page-anatomy.md)). | It is the record. Git, when the folder is a repository, holds its history. |
| The index in Postgres | Pages, chunks with embeddings, the keyword (full-text) index, links, timeline rows, and facts and takes parsed from the files. | Yes, from the files: `gbrain sync`, then `gbrain extract all`. Embeddings cost a provider call again. |
| Database-only records | Pages that have no file on purpose (private pages on a strict source, `storage.db_only` folders, a brain or source with write-through off), facts with no line in a file, [facts about a page a connector writes](entity-scoped-facts.md#facts-about-connector-pages), page revision history, receipts and other operational state ([the list](#only-in-the-database)). | No. Back up the database. |

Recall reads the index: hybrid search ranks keyword and vector matches
together, optionally reranked, and `recall` reads saved facts. Nothing is
"just a vector store": the vectors and the keyword index both point back at
pages whose text is in the files.

<a id="only-in-the-database"></a>
## What lives only in the database

Without a database backup, deleting the database loses these for good, also
when every file is in Git:

- **Facts taken from conversations** that have no line in a page's Facts
  table, and the record of facts you withdrew.
- **Life events and concepts** that the nightly run made. It saves them as
  pages without a file.
- **Private pages** on a strict source, pages in `storage.db_only` folders,
  and pages of a source with write-through off.
- **Answers saved with `gbrain think --save`.**
- **Who may sign in:** members, access tokens and connected apps, plus the
  settings saved with `gbrain config set` that live in the database.
- **History:** page revisions, write receipts and the job history.

The drift report has no file either, and the nightly summary has none when its
source has no checkout or `dream.synthesize.summary_file_write` is off. Losing
them does no harm, because gbrain writes new ones.

**A third place needs a copy of its own: `~/.gbrain` on the machine that runs
gbrain.** It holds `config.json` with provider keys and local settings, the
logins of connected accounts (`connectors/`, or encrypted in `credentials.json`) and the keys of the
[secret store](secret-store.md) (`secret-store/keys/`). Git has none of these,
a `pg_dump` has none, and `gbrain backup create` leaves credentials and key
files out on purpose. Keep the keys somewhere safe, for example with
`gbrain secrets key export`; accounts can be connected again.

## Where the folder is

A fresh `gbrain init` creates one source at
`~/.gbrain/content/<brain-id>/default` (under `GBRAIN_HOME` when it is set).
It is a plain folder until you make it a repository: `gbrain init --git`
initializes Git in a new empty folder (until its first commit, `gbrain sync`
reports it up to date and remote reads work as usual), `--content-root <path>` picks the
folder, and `gbrain sources add <id> --path <repo>` adds a Git repository
you already have. `gbrain sources harden <id>` adds the commit-and-push hook that
keeps a remote copy current. `gbrain sources list` shows every source and its
folder. A brain initialized with `--db-only` has no folder, and the database is its
record. Connector sources (Gmail, Calendar, GitHub) render their pages into
a folder of their own.

## How tightly the database follows Git

Each source with a Git checkout runs in one of two modes:

- **Mixed (the default).** Sync imports changes made in the files. A write
  lands in the file and the database together and is committed to Git
  afterwards. When the two disagree, sync keeps a database-only change or
  holds the page for review.
- **Strict, or git-canonical (opt-in per source).** Every file-backed write is
  committed to Git before the database records it, sync indexes committed
  files only, and Git wins any disagreement; the declared database-only
  classes above are the exception. See the [git-canonical design](../designs/GIT_CANONICAL_MEMORY.md).

Either way, a page with a file can be recovered from Git, and the database
still needs its backup. The difference is
whether the database can ever be briefly ahead of it.

## What to back up

- **The folder, through Git.** Push it somewhere you control. That covers every
  file-backed page and its history.
- **Your keys,** from `~/.gbrain`, as described above.
- **The database, always.** It holds what
  [lives only there](#only-in-the-database), and Git replaces none of it. On PGLite that
  is `gbrain backup create --output <absolute path>`; on Postgres, your
  provider's backups or `pg_dump`. Markdown export is
  not a database backup.

The full contract, with every table classified and the disaster-recovery
commands, is the [system of record](../architecture/system-of-record.md).
[Memory boundaries](memory-boundaries.md) covers what leaves the machine and
what sharing can and can't promise.
