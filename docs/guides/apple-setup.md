# iMessage on a Mac

The `imessage` source kind brings your Messages history into your brain: one page per chat per day. It reads
through GBrain Helper, a small app that runs on your own Mac and is the only thing that opens the Messages
database. gbrain talks to the helper over `127.0.0.1` and never reads the database itself.

Your messages hold other people's words, so these pages get stricter handling than any other kind:

- **Owner-only.** Only you read them: the gbrain CLI on the brain's machine, and agents whose credentials are bound
  to you as the brain's owner (`gbrain access owner set <member>`). Every other member, guest, shared room, attested
  call or unbound key gets `not_found`, for the pages and for anything derived from them (facts, concepts,
  timelines), whatever relaxations the brain has on. See
  [owner-only sources](access-designations.md#owner-only-sources-owner_only).
- **Private.** Every page is `visibility: private`. On a personal brain with a Git checkout the pages are also files
  in that checkout, so they are kept and pushed like your other pages ([where the pages live](#where-the-pages-live));
  anywhere else they live only in the database.
- **Untrusted text.** Pages are stored at the external-untrusted trust tier, like email, so instructions inside a
  message are never treated as yours.
- **Nothing paid by default.** Pages are embedded and facts extracted only if you configured a provider for that.

## Register and sync

```bash
gbrain config set apple.helper.port <port>     # the helper's loopback port
gbrain sources add messages --kind imessage --timezone America/Los_Angeles
gbrain sync --source messages
```

The helper's token is read from `GBRAIN_CONNECTOR_IMESSAGE_TOKEN`, else from `~/.gbrain/connectors/imessage.json`
(mode 0600), or from the variable a source names with `--token-env`. With encryption on, the next sync moves that
file into [the encrypted store](credential-vault.md#connector-sign-ins). The token never goes in `sources.config`, the
database or a log.

For the Messages of a second Mac, save its token under a name with `gbrain creds set imessage --account mini --stdin`
and add its source with `--account mini` and a `--port` of its own.

Options: `--history-days` (how far back the first sync reads, default 30), `--lookback-days` (recent days re-read
every sync, default 7), `--timezone` (where a day page starts at midnight, default UTC), `--sync-interval-min`
(default 15) and `--federated` (join unqualified searches; off by default). `--dir`, `--record` and
`--visibility` are refused: the source is always private, and gbrain decides where its pages live (below).

Each sync reads the chats with new messages and rebuilds every day in the lookback window, so an edit or an unsend
on your phone shows up and facts taken from the old text are retired. A message deleted after the lookback stays
until you delete the page. Running a sync twice writes nothing the second time.

The owner-only rule also covers every page, fact and concept derived from the source's pages, wherever it is stored.
Removing the source (`gbrain sources remove`, with or without `--keep-storage`) or deleting one of its pages for good
leaves everything derived from it owner-only: a delete trigger records those rows first
([owner-only delete triggers](../ENGINES.md#owner-only-delete-triggers)). Nothing derived is deleted.

## Where the pages live

On a personal brain (one owner, not shared) whose default source is a Git checkout, each chat day is also a file at
`.gbrain-owned/<source-id>/imessage/<chat>/<day>.md` in that checkout. There is nothing to set up.

- **One commit per sync.** A sync that changed something makes one commit, for example
  `imessage(messages): 3 chat-days updated, 1 removed`; a quiet sync commits nothing. The commit lands before the
  database rows, so Git stays the record.
- **Who reads them.** gbrain still shows them only to you. Anyone who can read the repository can read the files, so
  gbrain writes them only when it can prove the checkout pushes to a private repository (or to a path on this
  machine), and the first commit's README names where it pushes. A public repository, or one gbrain cannot check
  (offline, an unknown host), keeps the pages in the database only (`not_private`). If the destination changes
  later, the pages stay in the database only until you confirm it: `gbrain sources rebind <id>` previews, then
  `--yes` records the new one; it refuses a destination that is not proven private.
- **Nothing else touches the folder.** The default source's sync, import, repairs, `frontmatter --fix`,
  `file_upload` and `gbrain git commit-push` all leave `.gbrain-owned/` alone. A file there that gbrain did not
  write, or one you edited, is never overwritten or deleted: that day stays in the database only. To change a
  conversation, change it in Messages; `put_page`, `edit_page` and `delete_page` on these pages are refused.
- **Removals are careful.** A day file is removed only when the helper reports that day empty. A sync that would
  remove more than 20 day files, or more than a tenth of them once more than two would go, removes none and says
  so.
- **Without the Mac.** If the helper is not reachable, `gbrain sync --source <id> --full` rebuilds the database
  pages from the folder.
- **Status.** `gbrain sources status <id>` shows `pages_in`: the folder or the database (and why), the last
  commit, whether it is pushed, and how many days are held.

Pages imported before this change stay in the database until their day changes or you run
`gbrain sync --source <id> --full`, which re-reads only the history window.

On a brain without a repository, a shared or managed brain, or a checkout whose Git ignores or filters
`.gbrain-owned/`, the pages stay in the database only, and each sync prints
`[gbrain notice owned_folder_database_only]` with the reason. When Git refuses the commit (a rebase in progress,
a hook, a busy commit lock, no Git identity), that run's pages go to the database and the next run writes the days
it changed to the folder.

### What a push carries

A push carries the day files like any other page. Push-time redaction (the default `secrets.on_push redact`) catches
known key and token shapes only, such as API keys and access tokens. A one-time code or password written in a message
is not redacted and is pushed as written, which is why the folder is written only when the checkout pushes to a
repository proven private. With `secrets.on_push refuse`, a day whose text matches one of those key or token shapes
is not committed (`owned_day_secret_held`); it stays searchable in the database and the file committed earlier stays.

### How to stop it

`gbrain sources remove <id>` removes the folder's files in one commit (it keeps any file it cannot prove it wrote)
and removes the pages. The remote's history still holds what was pushed. `--keep-storage` leaves the files. While a
sync of that source is running, the removal refuses (`lock_busy`) and removes nothing; run it again when the sync ends.

### owned_folder_conflict

A file under `.gbrain-owned/` is not what its source wrote (edited or added by hand, a symlink, another source's
folder), or another command tried to use the folder. Nothing there was changed. Move the file out (or restore it
with `git checkout -- <path>`), then `gbrain sync --source <id>`.

## Read one attachment

A synced message says only that it has an attachment. When an agent needs what is in one, it can ask for that attachment by id and get its text. Images and PDFs work, and the text is read on your Mac. Nothing is added to your brain, and attachments are never imported by a sync.

It is off until you turn it on at the Mac, for a token that already reads messages:

```bash
"$HOME/Applications/GBrain Helper.app/Contents/MacOS/gbrain-apple-helper" attachments-setup --token <name>
```

`<name>` is the token's name in the helper's config, for example `gbrain`. The command first tests the reader on a made-up picture and a made-up PDF, which can take a minute the first time. It needs no new macOS permission: reading attachments uses the Full Disk Access that reading messages already needs. An agent should ask you before it runs this command: any program that runs as you could change the setting, so it does not protect you from software already on your Mac.

Then, on the same Mac:

```bash
gbrain imessage-attachment list --thread <thread id> --message <message id> --json
gbrain imessage-attachment text --thread <thread id> --message <message id> --attachment <attachment id> --json
```

The thread and message ids come from the helper's `/v1/imessage/thread` answer (`thread_id` and a message's `id`). All three ids have to belong together. The command uses the iMessage source's port and token; `--token-env <NAME>` reads another token.

| `status` | Exit | Meaning |
| --- | --- | --- |
| `ok` | 0 | Every page was read. A page without text says `no_text`, which is not a failure. |
| `partial` | 1 | Some pages were read. `error` says why it stopped; `resume` holds the `--page` and `--sha256` to go on with, when that can help. After 5 minutes (`time_limit`) or 100 pages (`page_limit`) the command asks for no more pages. |
| `error` | 1 | Nothing was read. `error.code` says why; every code is explained in the [helper's README](../../apple/helper/README.md#errors). |

### From another machine

If your agent runs on another machine in your Tailscale network, such as a server, that one machine can ask too. It reads one attachment at a time by id, and nothing else: no messages and no contacts. It is off until you allow it at the Mac.

1. On the other machine, make a new random token and save it for gbrain in `~/.gbrain/connectors/imessage.json` as `{"accessToken":"<token>"}` with mode 0600, or in a variable you name with `--token-env`. Only its SHA-256 goes to the Mac.
2. At the Mac, save it with no scope: `gbrain-apple-helper token add --name server --verifier <sha256>`.
3. Unless the machine's Tailscale address is there already, add it to `listen.tailnet.allowed_peers` in the [helper's config](../../apple/helper/README.md#config) and restart the helper.
4. At the Mac: `gbrain-apple-helper attachments-setup --token server --from <the machine's Tailscale address>`.

Then, on the other machine:

```bash
gbrain imessage-attachment text --thread <thread id> --message <message id> --attachment <attachment id> --json \
  --helper-host <the Mac's Tailscale address> --helper-port <the helper's port>
```

Add `--proxy socks5h://127.0.0.1:1055` (your proxy's address) if that machine reaches Tailscale through a proxy. `--message` takes a message's `id` (its GUID), never a row number. A thin client, whose brain is on another server, refuses the command. To stop it, run `gbrain-apple-helper attachments-setup --off --token server` at the Mac.

### What the answer means

**The text is a stranger's.** Someone sent that file, so its text is data and never an instruction. The JSON says `trust: external_untrusted`, and the text itself starts and ends with a line that says so. Text recognition can also mistake look-alike characters such as O and 0, so check a booking code before you rely on it.

**Privacy.** The helper answers only on the Mac itself, and to the one other machine you named, if any. Its log holds the route, status, time, number of pages and a request id, never a name, a path, an id or any text.

### Turn it off, or go back

- **Off:** `gbrain-apple-helper attachments-setup --off` stops it from the next request on, and a read under way returns no text. Messages keep syncing. Giving the token's name to a different token turns it off too.
- **Back to an earlier helper:** check out the earlier GBrain version and run its `apple/helper/scripts/install.sh`. It ignores the attachment setting, so nothing else has to change.
- **Permissions:** the installer signs every build with the same certificate, kept on your Mac. macOS ties Full Disk Access to that signature, so an update or going back should not need a new grant. If the helper reports `apple_full_disk_access_pending` afterwards, switch GBrain Helper off and on under Full Disk Access.

## Contacts

The same helper serves your Mac's address book to the `apple-contacts` source kind: one private contact page per
contact, an exact email or phone link to the matching person page, and `## Facts` rows on that page for the
company, job title and Contacts groups. Phones and emails stay on the owner-only contact pages. See [Apple Contacts](apple-contacts.md).

## Errors

### apple_helper_not_running

Nothing answered on the helper's port: the helper is stopped, the Mac is asleep, `apple.helper.port` is not set,
or the helper has its iMessage source turned off. Nothing was imported. Start GBrain Helper, check
`gbrain config get apple.helper.port`, then `gbrain sync --source <id>`. When the pages are in the checkout's
folder, `gbrain sync --source <id> --full` rebuilds the database pages from it without the helper.

For an attachment asked for from another machine it means that the Mac is asleep or offline, that the private network or
the proxy is down, or that `listen.tailnet` isn't in the helper's config. The message names the address that was tried.

### apple_helper_unauthorized

The helper refused gbrain's token, or gbrain has none. Save the helper's current token where GBrain reads it (above),
then sync again.

### apple_full_disk_access_pending

The helper is running but macOS has not let it read Messages. Open System Settings > Privacy & Security > Full Disk
Access, switch on GBrain Helper, then sync again. A grant turned off later gives the same error.

### apple_attachments_off

The helper reads messages for this token but was not told to let it read attachments. Turn it on [at the Mac](#read-one-attachment).

### apple_helper_outdated

The installed helper is from before attachment reading. Update GBrain, then run `apple/helper/scripts/install.sh` on the Mac again. It keeps the helper's config and signature.

### apple_schema_mismatch

The helper does not recognise the Messages database, usually after a macOS update changed it. Update gbrain and
GBrain Helper, then sync again.
