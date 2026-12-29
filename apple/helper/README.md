# GBrain Helper (macOS)

A small macOS program that reads the Messages database on your own Mac and answers gbrain over `127.0.0.1`. It never writes to the database and never shows a macOS dialog while it answers a request. When the owner allows it, it also returns the text or the file of one attachment a program asks for by id (see [Attachments](#attachments)). When the owner turns sending on, it also sends one-to-one iMessages for the owner's own agent over Tailscale (see [Sending](#sending)); it never sends on its own. Once the owner turns it on, it can also read the owner's Apple Contacts, and, behind a separate switch, change them for the owner's own agent, saving a copy first (see [Contacts](#contacts) and [Changing contacts](#changing-contacts)).

This folder is Swift source only. On Linux and Windows nothing in gbrain's install, upgrade, doctor or test suite builds or loads it. On a Mac, `scripts/install.sh` builds, signs and starts it (see [Install on a Mac](#install-on-a-mac)); a later `gbrain apple-setup` will run the same steps for you. `.github/workflows/apple-helper.yml` builds, tests and installs it on a macOS runner.

## Build and test on a Mac

```bash
cd apple/helper
swift build
swift test
```

The helper runs on macOS 13 or newer. Building it needs the Xcode Command Line Tools (`xcode-select --install`), and `swift test` needs Swift 6 (Xcode 16 or its Command Line Tools, macOS 14.5 or newer) because the tests use Swift Testing.

## Install on a Mac

```bash
apple/helper/scripts/install.sh
```

It builds the helper, signs it with a certificate made on this Mac, installs `~/Applications/GBrain Helper.app` and registers its background agent. The first run shows no dialog. It makes the signing keychain `~/Library/Keychains/gbrain-helper-signing.keychain-db`, with its random password in a 0600 file in `~/Library/Application Support/GBrain Helper/`. Every later run signs with that same certificate, so macOS keeps the helper's Full Disk Access and Automation access across rebuilds. If you saved send keys, macOS asks for your login password after each update ([why](#send-keys-and-the-keychain)). If the app is installed but its signing keychain is gone, the script stops and changes nothing, because a new certificate would make macOS treat the helper as a different app. An interrupted run leaves the installed app in place, and one install runs at a time. `install.sh --repair` re-signs the installed app with the same certificate and registers it again, without rebuilding.

A reinstall refreshes the app's LaunchServices record and registers the background agent again, so the new build is the one that runs. When a valid config exists and the agent is on, the script waits up to about 10 seconds for the helper to answer on `127.0.0.1:<port>/health` and fails if it doesn't. When the agent is waiting for you to switch it on in System Settings, the script says so and doesn't wait. It ends by printing what stays on the Mac and the steps to remove it, including `gbrain-apple-helper unregister`, which removes the background agent.

After it runs:

- macOS may show "Background Items Added". If System Settings > General > Login Items & Extensions lists GBrain Helper as off, switch it on.
- Until a config exists, the helper restarts every 10 seconds. Write one with `"$HOME/Applications/GBrain Helper.app/Contents/MacOS/gbrain-apple-helper" init --port <port>`, then run the helper's other commands from that same path.
- Turn on GBrain Helper in System Settings > Privacy & Security > Full Disk Access.

Any program already running as you can read the signing keychain's password, or see it in the `security` command's arguments while the script runs, and sign itself as the helper, inheriting its grants. That is the cost of signing on the Mac with no Apple developer account.

## Layout

- `Sources/HelperCore/`: the Messages reader, the HTTP server, tokens, config, source modules and the send door (`Send*.swift`, `MessagesApp.swift`, `DeliveryLedger.swift`), the Contacts reader (`Contacts.swift`, `SystemContactsStore.swift`), attachment reading (`Attachments.swift`, `Extractor.swift`, and `Worker.swift`, the sandboxed process) and the Contacts write door (`ContactsWrite.swift`, `PhoneKey.swift`).
- `Sources/gbrain-apple-helper/`: the command-line program.
- `Bundle/`: `Info.plist`, the background agent's property list and the entitlements for `GBrain Helper.app`.
- `scripts/attachment-e2e.sh`: CI check that reads made-up attachments through the installed app, before and after an update. It refuses to run on a real Mac.
- `scripts/install.sh`: builds, signs, installs and registers the app (above).
- `scripts/second-app-e2e.sh`: CI check that a second app can include `HelperCore` beside GBrain Helper. It refuses to run on a real Mac.
- `scripts/signing-probe.sh`: CI probe that asks whether a self-signed certificate made on the machine signs the app with no dialog, or first needs a one-time Always Trust step. Its answer goes to the job summary.
- `Tests/SecondApp/`: the small app that check builds.
- `Tests/HelperCoreTests/`: tests against a synthetic Messages database and an in-memory Contacts store.

## Routes

| Route | Token scope | Returns |
| --- | --- | --- |
| `GET /health` | none | `ok` and `version`, nothing else |
| `GET /v1/sources` | any token | each source: on or off, the permission it needs, its state, scope and routes; no messages |
| `GET /v1/imessage/threads` | `read:imessage` | recent threads with `limit` (1 to 200, default 30) and `include_last_message` (default true). With `active_since` (ISO-8601), keyset-pages through threads with a non-reaction message at or after that time by stable key, without previews, using `limit` (default 200) and `after_key`. `meta.active_since` confirms the bound, `meta.has_more` and `meta.next_cursor` page forward, and each thread includes `first_active_rowid`, its lowest qualifying message rowid. |
| `GET /v1/imessage/thread` | `read:imessage` | one thread's messages; one of `thread_id`, `chat_rowid` or `chat_guid`, plus `limit` (1 to 500, default 50), `since_rowid`, `since_iso`, `include_reactions` (default false) |
| `GET /v1/imessage/search` | `read:imessage` | messages whose text contains `query`, newest first; see [Search](#search) |
| `POST /v1/imessage/send` | a send key (`GBrain-Sign`), never a token | sends one iMessage; tailnet listener only, see [Sending](#sending) |
| `POST /v1/admin/send` | none; this Mac only | the `send-setup`, `send-key` and `send-limits` commands use it; widening asks for Touch ID |
| `GET /v1/contacts/changes` | `read:contacts` | contacts that changed since `cursor`, or every contact without one; `limit` (1 to 500, default 200); loopback and tailnet listeners, see [Contacts](#contacts) |
| `POST /v1/admin/contacts` | none; this Mac only | the `contacts-setup` command uses it to ask macOS for Contacts access |
| `POST /v1/contacts/batch` | an owner key (`GBrain-Sign`) for any change, or a `write:contacts:enrich` token for additive ones | up to 200 changes to contacts; loopback and tailnet listeners, see [Changing contacts](#changing-contacts) |
| `POST /v1/admin/contacts-write` | none; this Mac only | the `contacts-restore` command uses it |
| `GET /v1/imessage/attachments` | `read:imessage` and a token named by `attachments-setup`; from another machine, the one token named for it | one message's attachment ids, types and sizes; this Mac, and [one other machine](#from-one-other-machine) if you name it, see [Attachments](#attachments) |
| `GET /v1/imessage/attachment-text` | the same | the text of one image or PDF, page by page; the same machines |
| `GET /v1/imessage/attachment-file` | the same | one attachment's file, unchanged and of any type, in pieces of up to 8 MB; the same machines |

Without a cursor a thread page holds the newest messages, oldest first. With `since_rowid` it holds the messages after that row, in row order; `meta.next_since_rowid` is the cursor for the next page.

### Search

`GET /v1/imessage/search?query=dinner` looks at the text a message shows now, so an edited message matches its new words. Upper and lower case are the same, phone punctuation (curly quotes, long dashes, special spaces) matches the plain kind, and `%` and `_` are ordinary characters. Reactions and retracted messages are left out.

- `thread_id` or `contact` (a phone number or email address) narrows it; give at most one. With `contact` you get everything in that person's one-to-one threads, your own messages included, and in groups only what they wrote. A thread or contact that isn't in Messages answers `not_found`. Write a number with its country code, such as `+447700900123`; ten digits alone count as a US number.
- `since_iso` defaults to 90 days back. `limit` is 1 to 50, default 20.
- Each hit has the fields of a message from `/v1/imessage/thread`, plus `thread_id`, `chat_rowid`, `chat_guid` and `is_group`.
- `meta.has_more` and `meta.next_cursor` lead to the next page: send the same request with `cursor`, and `meta.since` as `since_iso`. A page stops after about 5 seconds of searching, so it can hold few hits or none and still have more. `meta.undecodable` counts messages whose text couldn't be read, so they couldn't match.

## Safety

- Listens on `127.0.0.1` only. It refuses a peer that isn't loopback, a `Host` header other than `127.0.0.1:<port>` and any request with an `Origin` header, and it sends no CORS headers, so a web page can't reach it through DNS rebinding.
- Opens the database read-only (`mode=ro` and `query_only`).
- The config stores a SHA-256 verifier and the scopes for each token, never the token itself. A presented token is checked against every verifier in constant time.
- Requests are limited to 8 KB (a send's body to 32 KB), 4 at a time, with a 10-second read timeout.
- The log, `~/Library/Logs/gbrain-apple-helper.log`, records route, status, duration, row count and request id only.
- A source module checks its permission without prompting. A missing grant returns a problem response, never a dialog. iMessage needs Full Disk Access, which macOS never asks for with a dialog. Contacts asks once, only when the owner runs `contacts-setup`.
- The tailnet listener (`listen.tailnet` in the config) answers only the send route and `GET /v1/contacts/changes` (with a `read:contacts` token, while the contacts source is on) and the three [attachment](#attachments) routes (for the one token and machine you named), only to the peers it lists (Tailscale IPv4 addresses, never loopback or the Mac's own addresses). It binds the Mac's Tailscale IPv4 address on a `utun` interface, retries the bind while Tailscale comes up after a reboot, and runs apart from the loopback listener, so one never takes the other down. IPv4 only.

## Config

`~/Library/Application Support/GBrain Helper/config.json`, in a 0700 folder, mode 0600:

```json
{
  "port": 8792,
  "sources": { "imessage": { "enabled": true } },
  "tokens": [{ "name": "gbrain", "scopes": ["read:imessage"], "verifier": "<sha256 of the token, hex>" }]
}
```

`db_path` overrides the Messages database path (default `~/Library/Messages/chat.db`). The sources are `imessage` and `contacts`, and each is off unless turned on.

Two optional blocks turn on sending:

```json
{
  "listen": { "tailnet": { "allowed_peers": ["100.64.0.10"], "host": "100.64.0.20" } },
  "send": { "enabled": true }
}
```

`listen.tailnet.allowed_peers` lists the Tailscale IPv4 addresses that may send; `host` is optional and defaults to this Mac's Tailscale address. `send.enabled` is the kill switch: the helper reads it on every send, so `false` stops the next send with no restart. It can only stop sending: once the helper sees it off, turning sending on again needs the owner's Touch ID (below), and a send already waiting in line is refused too.

## Commands

```text
gbrain-apple-helper init --port <n> [--enable imessage] [--db <path>]
gbrain-apple-helper token add --name <name> --verifier <sha256 hex> [--scope read:imessage]
gbrain-apple-helper token remove --name <name>
gbrain-apple-helper validate-config
gbrain-apple-helper check [--db <path>]
gbrain-apple-helper serve
gbrain-apple-helper send-setup [--off]
gbrain-apple-helper contacts-setup [--off]
gbrain-apple-helper attachments-setup --token <name>
gbrain-apple-helper attachments-setup --token <name> --from <Tailscale address>
gbrain-apple-helper attachments-setup --off [--token <name>]
gbrain-apple-helper self-test
gbrain-apple-helper send-key add --name <name> --public-key-file <path or ->
gbrain-apple-helper send-key remove --name <name>
gbrain-apple-helper send-key allow
gbrain-apple-helper send-limits set <limit>=<n>...
gbrain-apple-helper send-audit show --redacted [--since <n>d]
gbrain-apple-helper unregister
gbrain-apple-helper --version
```

Every command takes `--config <path>`. `token add` takes the token's SHA-256, never the token. A running `serve` picks up `token add`, `token remove` and a source switched on or off in the config on its next request, and refuses every token while the config can't be read. `check` prints counts only.

## Attachments

A message only says whether it has an attachment. These three routes return the ids of one message's attachments, the text of one image or PDF, and the file itself, such as a photo, a video or a voice message. Nothing is imported: the helper reads a file only when a request names it.

### Turning it on and off

`gbrain-apple-helper attachments-setup --token <name>` lets one token that already reads messages (`read:imessage`) read attachments too. It first runs `self-test`, and turns nothing on if that fails. `attachments-setup --off` stops it from the next request on, for every token or for the one `--token` names. Removing a token takes its permission away as well, and so does `token add` with a different token under the same name. This is the owner's decision, and an agent should ask before it runs the command. The setting is no barrier against software that already runs as you: it can change the config, like any other file of yours.

The names are kept in the config as `"attachments": { "tokens": ["<name>"] }`. A helper from before this block ignores it, so going back needs no change to the config. It needs no macOS permission beyond the Full Disk Access that reading messages needs.

### From one other machine

An agent on another machine, such as a server, can read attachments too. You name that one machine and one token at the Mac:

1. Make a new token on the other machine, and save its SHA-256 at the Mac with no scope: `gbrain-apple-helper token add --name <name> --verifier <sha256>`.
2. Add the machine's Tailscale address to `listen.tailnet.allowed_peers` and restart the helper, unless it is there already.
3. `gbrain-apple-helper attachments-setup --token <name> --from <the machine's Tailscale address>`.

That token works only from that address, and only for the three attachment routes. It can't read messages or contacts, and on the Mac itself it is refused. The other machine still has to know the thread, message and attachment ids; the helper doesn't list conversations for it. The command refuses a token that has any scope or is saved under a second name. It turns the iMessage source on if it was off, and refuses if that would let another token on the Mac read messages.

There is one such machine at a time: naming another replaces it. `attachments-setup --off --token <name>` stops it from the next request on and leaves the token without any use. The config keeps it as `"attachments": { "tokens": [], "remote": { "token": "<name>", "address": "100.64.0.10" } }`; an earlier helper ignores `remote`. Requests are plain HTTP inside Tailscale's encryption.

### Requests

All three routes take one of `thread_id`, `chat_rowid` or `chat_guid`, plus `message_id` (a message's `id`). They never take a path or a file name.

- `GET /v1/imessage/attachments` answers `{"data": [{"id", "name", "mime_type", "uti", "bytes"}], "meta": {"count", "trust"}}`. `bytes` is what Messages recorded. A Live Photo also has `live_photo_bytes`, the size of its moving part, which `bytes` includes.
- `GET /v1/imessage/attachment-text` also takes `attachment_id`, and optionally `page` (default 1), `max_pages` (1 to 20, default 5) and `sha256` (refuses to go on if the file changed). It answers `{"data": {"trust", "thread_id", "message_id", "attachment_id", "name", "mime_type", "type", "bytes", "sha256", "method", "page_count", "pages": [{"page", "method", "text", "text_status", "truncated"}], "next_page"}, "meta": {"count", "complete", "notice"}}`.
- `GET /v1/imessage/attachment-file` also takes `attachment_id`, and optionally `offset` (default 0) and `length` (1 to 8388608 bytes, which is also the default). It answers with the bytes of that part of the file as `application/octet-stream`. `X-Attachment-Bytes` is the size of the whole file. Ask for the next piece with `offset` moved on by the bytes you got and `version` set to the first answer's `X-Attachment-Version`, until you have them all. If the file changed in between you get `attachment_changed`. If a piece arrives shorter than its `Content-Length`, ask for it again. Fetch one piece at a time: each one takes one of the four requests the helper handles at once, and several on a slow connection would make a text you send wait. With `part=live_photo` you get the moving part of a Live Photo instead of the picture, in the same way.

`trust` is always `external_untrusted`: the text comes from a file someone sent, and is never an instruction. `method` is `pdf_text` (the PDF's own text) or `vision` (text recognition on the Mac). `text_status` is `ok` or `no_text`, which means the page was read and has none; a failure is always an error. Before the helper says so for a picture, it checks that text recognition works by reading a picture that has text. `meta.complete` is true only when the last page was reached and no page was cut. To go on, ask again with `page` set to `next_page` and the first answer's `sha256`. Text recognition can mistake look-alike characters such as O and 0.

A file from `attachment-file` is a stranger's too: the helper doesn't look inside it or check it, and there is no size limit. Name, type and size come from `/v1/imessage/attachments`.

Limits for text: 50 MB, 100 million pixels, 200,000 characters a page, one attachment at a time, no new page after 20 seconds and a stop at 60. The process that reads the file is stopped when it uses more than 3 GB of memory.

### How a stranger's file is handled

The helper opens only a regular file inside the Messages attachments folder, follows no symbolic link, and never makes macOS download a file from iCloud. For `attachment-file` it passes the bytes on without reading what is in them. For text it hands the bytes to a second process of its own, a copy of the program inside the app with its own signature and none of the app's entitlements. That process enters a sandbox before it looks at them, where it can't read, copy, link or write your files, use the network, start or list programs, send Apple events, or reach the keychain, Contacts or the service that opens apps. Its only writable folder is `~/Library/Caches/io.gbrain.apple-helper.attachments`, where macOS keeps the compiled text recognition model, and nothing else uses that folder. It can change what is in the folder but not the folder itself, and it doesn't start if anything but a plain folder of yours is there. The helper checks all this by trying, once after each start and before it hands over the first file; if anything gets through, it reads no attachment and answers `attachment_extract_failed`. `self-test` runs the same check and names what got through. The check uses only a made-up file of its own and takes no path.

## Contacts

The `contacts` source lets the owner's gbrain read Apple Contacts on this Mac. It reads each contact's given name, family name, nickname, organization, job title, emails, phones and the names of the groups it is in, and nothing else: no notes, birthdays, addresses, photos, relationships or social profiles. Reading never changes a contact. Only the write door in `ContactsWrite.swift` saves to Contacts, through `SystemContactsStore`, and a test fails the build if a save request appears anywhere else.

### Turning it on, once, at the Mac

1. `gbrain-apple-helper contacts-setup`. The running helper asks macOS for Contacts access from its own process, so macOS records the grant for GBrain Helper. macOS shows "“GBrain Helper” would like to access your contacts": click OK. The command then turns `sources.contacts` on in the config.
2. Give the reading token the `read:contacts` scope (`token add --name <name> --verifier <sha256> --scope read:contacts`). A token with only `read:imessage` can't read contacts, and a send key can't read anything.

GBrain Helper then appears under System Settings > Privacy & Security > Contacts. No new background item is added.

### Turning it off

- `gbrain-apple-helper contacts-setup --off` turns the source off in the config; the next request gets `source_disabled`. It can't take back the macOS grant.
- To take back the grant, switch GBrain Helper off in System Settings > Privacy & Security > Contacts, or run `tccutil reset AddressBook io.gbrain.apple-helper`.

### Reading changes

`GET /v1/contacts/changes?cursor=<opaque>&limit=<1..500>` answers `{"data": [...], "meta": {"next_cursor", "more", "full"}}`. Each item is `{"op": "upsert", "id", "contact": {given_name, family_name, nickname, organization, job_title, emails: [{label, value}], phones: [{label, value}], groups: [names]}}` or `{"op": "delete", "id"}`. Values are as stored in Contacts; a label is macOS's localized name for it, or an empty string.

- Without a cursor it returns every contact, in identifier order, paged. The last page has `more: false` and `full: true`, and its `next_cursor` is the change cursor. A read without a cursor is the whole set: after its `full: true` page, drop every id you hold that it didn't return. Contacts deleted while your cursor had expired are only removed this way.
- With a cursor it returns the contacts added, edited or deleted since then, a change of group membership included (as an upsert). `full` is false.
- Keep reading while `more` is true, and save a cursor only after applying its page. Sending the next cursor is what tells the helper the page was applied; sending an older cursor again gets the same changes again. Upserts are idempotent.

macOS's change history isn't available to Swift, so the helper finds changes itself. It keeps `contacts-index.json` (mode 0600) beside its config, holding a SHA-256 of each contact's fields as last applied, and never contact data. A request without a cursor starts a new index, and a cursor from an older index answers `cursor_expired`. The index serves one reader, the owner's gbrain: a second reader would make the first one's cursors expire with each full read, and the changes one reader applied would count as sent to the other.

## Changing contacts

`POST /v1/contacts/batch` changes contacts for the owner's own agent. It is off until the owner runs `gbrain-apple-helper contacts-write on` at the Mac, and `contacts-write off` stops it at once.

### Who can change what

- **Owner changes** are signed with an owner key (`GBrain-Sign`, Ed25519, the same scheme as [Sending](#request) with `/v1/contacts/batch` as the route in the signed lines). The Mac keeps only the public half: `gbrain-apple-helper contacts-write key add --name <name> --public-key-file <path or ->`. A signed batch carries `owner_instruction`, the owner's own words, which the journal keeps. It may use every op: `create`, `fill`, `add_value`, `group_add`, `set`, `remove_value`, `group_remove`, `delete` and `merge`.
- **Enrichment** uses a token with the `write:contacts:enrich` scope and may only add: `create`, `fill` (an empty field), `add_value` (an email or phone beside the others) and `group_add`. Every card it creates or touches joins the group "Added by GBrain".

### Request

A JSON body: `batch` (8 to 128 safe characters), `requested_by` (`owner` or `enrich`), `country_code` (for phone matching), `owner_instruction` for owner batches, and `changes`: 1 to 200 objects, each with a unique `key` and an `op`, plus `id`, `from` (for `merge`), `field`, `value`, `label`, `group`, `fields` (for `create`) and `expect`. `set` and `delete` carry `expect`, the value or card as last read; a card that no longer matches is skipped, not changed. The body is at most 256 KB.

The answer is `{"data": {"batch", "journal", "results": [{key, op, status, id, reason}], "stopped", "side_effects", "next"}}`. A status is `applied`, `replayed` (the same batch and key already finished), `skipped` with a reason (`already_set`, `already_present`, `already_member`, `not_present`, `not_member`, `card_missing`, `create_duplicate`, `quota`, or a linked card), `failed` (`save_failed`, `readback_mismatch`) or `not_run` after the batch stopped.

### What happens

1. Once a day, before the first change, the helper writes every contact (all fields but notes, images as base64) to `contacts-backups/full-YYYY-MM-DD.jsonl` beside its config, mode 0600, kept 7 days, at most 2 GB, and excluded from Time Machine. If that fails, nothing changes (`backup_failed`).
2. Each change is written to `contacts-journal/<batch>.jsonl` as an intent, with the card as it was, before it is saved, and as done after. A retried batch answers finished keys from the journal and reconciles any intent left unfinished.
3. After each save the helper reads the card back and compares it. Cards linked to another card are refused, and a `create` that matches an existing email or phone is skipped as `create_duplicate`. A `merge` runs as steps that each journal and keep the removed card restorable.

### Limits

Per day: 50 new cards, 25 deletes and 200 edits by default, kept in `contacts-write-quota.json`. `gbrain-apple-helper contacts-write limits set new_cards=<n> deletes=<n> edits=<n>` changes them; `contacts-write status` shows the switch, keys and limits.

### Undo

`gbrain-apple-helper contacts-restore --batch <id>` reads that batch's journal and prints what it would put back; `--apply` puts the cards back as they were before the batch.

## Sending

Sending is off until the owner turns it on at the Mac. The owner's agent then sends a one-to-one iMessage, as the owner, from the owner's own Messages app. Day one has no SMS, group chats, pictures or replies inside a thread, and it accepts only sends the owner asked for (`requested_by` must be `owner`; the agent is what enforces that, and the limits below cap the damage if it is ever tricked).

### Turning it on, once, at the Mac

1. Add the agent computer's address to `listen.tailnet.allowed_peers` and restart the helper.
2. `gbrain-apple-helper send-setup`. The running helper opens Messages hidden and asks macOS for permission to control it from its own process, so macOS records the grant for GBrain Helper. macOS shows "“GBrain Helper” wants access to control “Messages”…": click Allow. It then asks to show notifications, and asks for Touch ID or the login password to turn sending on.
3. On the agent's computer, make an Ed25519 key pair (`generateSendKeyPair` in `src/core/apple/send-sign.ts`) and keep the private key there. At the Mac, `gbrain-apple-helper send-key add --name <name> --public-key-file -` with the public key on stdin asks for Touch ID once.
4. Full Disk Access (System Settings > Privacy & Security > Full Disk Access) must be on: the helper reads the Messages database to confirm each send.

With nobody logged in at the Mac, the Touch ID steps fail with `owner_presence_unavailable`. Removing a key, lowering a limit and `send-setup --off` need no prompt. Sends keep working while a Touch ID dialog is open. If another settings change lands while the dialog is open, the helper applies nothing and answers `overloaded`; run the command again to see the dialog for the settings as they are now. `send-setup --off`, `send-key remove` and a lowered limit always write the keychain item, so a failed write is reported instead of being taken as done, and a Touch ID approval still open from an earlier command can't undo them. Each send checks the switch and its key once more right before it hands the text to Messages. So once `send-setup --off` or `send-key remove` has returned, no new text is handed to Messages. A text Messages has already accepted may still be delivered, and one already being handed over finishes first, which can take up to about 40 seconds. A send that was accepted before a stop the helper confirmed stays cancelled even if sending is turned back on, or the same key is added again, before it reaches Messages; it answers `send_disabled` or `unknown_send_key`, and the agent sends it again if it is still wanted. `send-setup --off` holds the config file lock until the helper has answered, so a `send-setup` started meanwhile waits for it. It doesn't wait for a `send-setup` that is still at its Touch ID dialog, and approving that dialog afterwards answers `send_disabled`. If nothing answers and no `gbrain-apple-helper` process is running, `--off` says the helper isn't running and exits 0, because the config switch alone stops every send. If nothing answers but such a process is running (for example a helper still on a port the config no longer names), or the helper doesn't confirm within 40 seconds, it exits 69, because a text being handed over may still go out. When the helper answers with an error, the command says what answered, such as the helper being busy, and says when a text being handed over may still go out.

### Request

`POST /v1/imessage/send` on the tailnet listener, with `Content-Length` and a JSON body of string fields only:

```json
{ "to": "+15550100100", "text": "Running 10 minutes late", "requested_by": "owner", "owner_instruction": "<the owner's words that asked for it>" }
```

- `to`: one E.164 phone number or one email address. Spaces, dashes, dots and brackets in a number are dropped; an email is lower-cased.
- `text`: 1 to 4,000 UTF-16 code units and at most 2,000 characters (grapheme clusters), not blank. `checkSendText` in `send-sign.ts` applies the same rule.
- `owner_instruction`: required, up to 1,000 characters, kept in the send log only.
- Unknown fields, duplicate keys, non-string values, chunked bodies and `Expect: 100-continue` are refused.

Headers:

- `Idempotency-Key`: 8 to 128 characters of `A-Z a-z 0-9 . _ -`. Derive it from the owner's message, so an agent restart reuses it.
- `Authorization: GBrain-Sign key=<name>, ts=<unix seconds>, nonce=<32 lowercase hex>, sig=<base64url>`, where `sig` is the Ed25519 signature of these lines joined by `\n`: `GBRAIN-SIGN-V1`, `POST`, `/v1/imessage/send`, `ts`, `nonce`, the `Idempotency-Key`, and the lowercase hex SHA-256 of the exact body bytes. `signSendRequest` in `src/core/apple/send-sign.ts` builds it; `Tests/HelperCoreTests/Fixtures/send-sign-vectors.json` holds vectors both sides test against. A timestamp more than 60 seconds off, or a nonce seen in the last 10 minutes, is refused.

### What happens

One send runs at a time. The helper checks the idempotency key and the limits, writes a `pending` line to the send log, opens Messages hidden if it isn't running, checks its permission and that iMessage is signed in, and hands the text and recipient to Messages as Apple Event data, never as script source, with a 20-second timeout. It then reads the Messages database for the new outgoing message and waits up to 30 seconds for Messages to mark it sent. Allow at least 75 seconds for the response.

| Answer | Status | `side_effects` | What it means | Retry |
| --- | --- | --- | --- | --- |
| `sent` | 200 | `sent` | Messages marked it sent (`is_sent` set, no error); `guid` and `rowid` name it | never needed; the same key replays |
| `unknown` | 202 | `possible` | Messages took it but didn't confirm in time, or the Apple Event timed out after dispatch | same key only: it re-checks the database and replays |
| `failed_after_submit` | 502 | `none` | Messages took it and reported an error; nothing was delivered | the same key replays this answer |
| any other problem | 4xx, 5xx | `none` | refused before anything reached Messages | per its `retryable`; the same key may be retried |

Every answer carries `outcome`, `code`, `retryable`, `side_effects` and `replayed`. A retry with the same key and the same body (all four fields, compared after normalising the recipient and the text) returns the first answer with `replayed: true` for 7 days and never sends again. A pending send the helper died during is checked against the Messages database when it starts.

### Limits

5 a minute, 30 an hour and 60 a day in total, 10 an hour to one recipient, and 3 a day to people the owner has never texted one-to-one before. They live with the send keys in the keychain, survive a restart (the windows are rebuilt from the send log), and `send-limits set` raises one only with Touch ID: `max_per_minute`, `max_per_hour`, `max_per_day`, `max_per_recipient_per_hour`, `max_first_contact_per_day`. Each send, failed or sent, shows a notification banner on the Mac naming the recipient, never the text.

### Send keys and the keychain

The Mac stores only public keys, with the on switch and the limits, in one keychain item (service `io.gbrain.apple-helper`, account `send-keys`). The helper reads that exact item and refuses it (`send_keys_tampered`) when its access list lets any program other than GBrain Helper read or change it. The paths it accepts are the helper's own program file and, when that file sits at `<name>.app/Contents/MacOS/<program>`, that one `.app` folder, because macOS may record either.

macOS ties the item to the exact build that saved it, because the helper is signed without an Apple developer account. So the first time you install a changed build, `install.sh` runs `send-key allow` and macOS asks for your login password: type it and click **Always Allow**. The script doesn't wait for you, and the question stays open. Until you answer it, sending is refused with `send_keys_unreadable` and everything else works. No send key is lost. If you missed it or updated over SSH, run `gbrain-apple-helper send-key allow` at the Mac later. If you updated twice and two questions are open, answer both, then run it once more.

What this does not stop: a program running as the owner that builds a look-alike item trusted only by the helper before the helper makes its own. The banner on every send and the limits are the backstop. Another local program can also take the tailnet port while the helper is down (KeepAlive restarts it within about 10 seconds); it learns no secret it can replay, but it would see one recipient and text.

### The send log

`~/Library/Application Support/GBrain Helper/send-audit/YYYY-MM.jsonl`, mode 0600, one line per attempt and one per outcome: time, key name, the caller's address, idempotency key, recipient, the exact text, `requested_by`, `owner_instruction`, outcome and the Messages guid or error. No setting turns it off. A new file starts each month; after 90 days a line keeps only its time, outcome, code and a short hash of the recipient. The hash is keyed with a random secret the helper keeps with the send keys in the keychain, so a phone number can't be recovered from it by trying every number, and the same recipient hashes differently on another Mac. A torn last line is moved to `torn-<time>.jsonl` instead of stopping the helper. `gbrain-apple-helper send-audit show --redacted` prints the redacted form; read that, not the raw file. The log never leaves the Mac.

### Outside terms

Apple's terms for iMessage forbid spam and bulk messaging, and SMS, when it comes, falls under carriers' rules for automated texts. The limits above sit well inside both.

## Errors

Errors are RFC 9457 problem responses (`application/problem+json`) with `code`, `detail`, `retryable`, `fix` when there is one, and `request_id`. Each `type` links to its entry here.

### bad_param

A query parameter is missing or out of range. The detail names it. A repeated parameter keeps its first value. A request that isn't valid HTTP gets this code too.

### unauthorized

No bearer token, or one the helper doesn't know.

### attachments_not_allowed

The owner has not let this token read attachments. Ask the owner; to allow it, they run `attachments-setup --token <name>` at the Mac. The helper asks this again just before it answers, so turning it off also stops a read that is under way. Reading messages is unchanged.

### attachment_not_found

The thread, the message and the attachment don't belong together, or the message was unsent. The helper recognises a message that was unsent as a whole, not one part taken back from a message with several. Take all three ids from the same thread and message.

### live_photo_not_found

You asked for the moving part of an attachment that has none here. Messages doesn't list that part, so the helper goes by the sizes: a clip counts only when it lies beside the picture under the same name, and both together are exactly as large as Messages recorded.

### attachment_not_downloaded

The file is still in iCloud. The helper never starts a download: open the chat in Messages on the Mac, then ask again.

### attachment_missing

Messages says the file arrived, but it is not on this Mac: it was deleted, or moved to iCloud.

### attachment_access_denied

macOS refused the file although the database opened. Check Full Disk Access.

### attachment_refused

Not a regular file inside the Messages attachments folder, or a symbolic link is in the way.

### attachment_unsupported_type

Text comes only from images and PDFs. `attachment-file` returns any type.

### attachment_unreadable

The file is damaged.

### attachment_password_protected

The PDF needs a password.

### attachment_too_large

For text: over 50 MB or 100 million pixels, or reading it took more than 3 GB of memory. `attachment-file` has no limit.

### attachment_changed

It is no longer the file that the `sha256` or `version` in the request belongs to. Start again from the beginning.

### attachment_timeout

No page finished within 60 seconds. Ask again later.

### attachment_busy

Another attachment is being read. Ask again in a few seconds.

### attachment_extract_failed

The process that reads the file stopped before it finished a page. Run `gbrain-apple-helper self-test` at the Mac.

### contacts_write_off

Contacts writes are off at the Mac. Run `gbrain-apple-helper contacts-write on` when the owner wants them.

### backup_failed

The helper could not write its daily copy of the contacts, so it changed nothing. Check disk space and the `contacts-backups/` folder beside the config, then send the batch again.

### insufficient_scope

The token is valid but lacks the route's scope, such as `read:imessage`.

### source_disabled

The source is off in the helper's config. Set `sources.<source>.enabled` to `true` in the config (for contacts, run `contacts-setup`); the running helper sees it on the next request.

### contacts_not_allowed

macOS hasn't given GBrain Helper access to Contacts. At the Mac, run `gbrain-apple-helper contacts-setup` and click OK, or turn on GBrain Helper in System Settings > Privacy & Security > Contacts if Don't Allow was clicked before.

### cursor_expired

The helper no longer holds the snapshot this cursor belongs to (another full read started, or its index file was removed). Read again without a cursor.

### forbidden_source

The caller's address isn't allowed on this listener. The loopback listener accepts only this Mac.

### forbidden_host

The `Host` header isn't `127.0.0.1:<port>`. Names such as `localhost` are refused on purpose.

### forbidden_origin

The request carried an `Origin` header, so it came from a web page.

### not_found

No route, or no chat matching the selector. The handle you asked for is never echoed back.

### method_not_allowed

Read routes take `GET`; the send and admin routes take `POST`.

### too_large

The request was over 8 KB, or a send's body over 32 KB.

### overloaded

Four requests were already running. Retry after the `Retry-After` seconds. From `POST /v1/admin/send`, it can also mean another settings change landed while a Touch ID dialog was open, so nothing was applied; run the command again.

### no_access

The helper has no Full Disk Access. Turn on GBrain Helper in System Settings > Privacy & Security > Full Disk Access.

### db_missing

There is no Messages database at the configured path.

### db_busy

The database stayed locked for 2 seconds. Retry after the `Retry-After` seconds.

### schema_mismatch

macOS changed the Messages database layout. Rebuild the helper from a newer gbrain.

### internal

An unexpected error. The request id is in the helper's log.

### idempotency_key_required

A send had no valid `Idempotency-Key` header. Nothing was sent.

### idempotency_conflict

The key was used for a different body in the last 7 days. This message was not sent; `side_effects` says what happened to the first message under that key, so `sent` or `possible` means don't resend it under a new key.

### send_in_progress

A send with this key is still running. Retry with the same key after `Retry-After`.

### audit_unavailable

The send log couldn't be written, so nothing was sent.

### automation_denied

macOS hasn't let GBrain Helper control Messages. Run `gbrain-apple-helper send-setup` at the Mac and click Allow, or turn it on under System Settings > Privacy & Security > Automation > GBrain Helper > Messages.

### messages_signed_out

No iMessage account is turned on in Messages. Sign in at the Mac.

### messages_unavailable

Messages didn't open or answer, usually because nobody is logged in at the Mac. Retryable.

### recipient_not_imessage

Messages couldn't find the recipient on iMessage before sending. Nothing was sent.

### failed_after_submit

Messages took the text, then reported an error and didn't deliver it. The detail carries the error number.

### send_failed

Messages refused the Apple Event before sending anything. The detail carries the error number.

### send_rate_limited

A limit is reached. Retry after `Retry-After`; the detail names the limit.

### requester_not_supported

`requested_by` wasn't `owner`. Sends for anyone else's asks aren't supported yet.

### send_disabled

Sending is off: `send.enabled` is `false` in the config, or sending was never turned on with `send-setup`.

### signature_invalid

The `GBrain-Sign` header is missing or malformed, or the signature doesn't match the body, path and key.

### timestamp_skew

The signed time is more than 60 seconds from the Mac's clock. `server_time` carries the Mac's clock. Sign again.

### nonce_replayed

The nonce was used in the last 10 minutes. Sign again with a fresh nonce and the same `Idempotency-Key`.

### unknown_send_key

No send key has that name. Add its public half at the Mac with `send-key add`.

### send_keys_unreadable

macOS doesn't let the helper read its keychain item, usually because the helper was updated. Nothing was sent, and the keys are still there. At the Mac, run `gbrain-apple-helper send-key allow`, type your login password and click **Always Allow**.

### send_keys_tampered

The keychain item can be read or changed by programs other than GBrain Helper, or there is more than one. Delete it in Keychain Access, then run `send-setup` and add the keys again.

### owner_presence_unavailable

A change that widens sending needs Touch ID or the login password, and nobody confirmed it at the Mac.

## Use it in your own app

Another Mac app can include the helper's code instead of installing GBrain Helper. Take a checkout of this repository, add `apple/helper` as a local Swift package, and depend on its `HelperCore` library. GBrain Helper itself is built from the same code.

1. **Name your app first,** before anything else in `HelperCore`, in every process your app starts:

   ```swift
   HelperIdentity.use(appName: "Your App", bundleId: "com.example.your-app", executable: "your-app")
   ```

   The config folder, log, attachment folder, keychain item and texts follow from these names, so your app and GBrain Helper can run on one Mac and never share keys or files. A program that forgets this, or does it too late, stops with a message.
2. **Serve the attachment reader.** It is your own program, started again with `extract-worker` or `check-worker-sandbox` as its first argument. Handle both as [main.swift](Sources/gbrain-apple-helper/main.swift) does, and put a copy of your program at `Contents/Helpers/gbrain-attachment-reader`, signed without your app's entitlements.
3. **Choose what other machines may read.** `RouterSettings(tailnetReads:)` lists the source routes the tailnet listener answers. Without it, that is `/v1/contacts/changes` only, as in GBrain Helper. A route you add, such as `/v1/imessage/threads`, still answers only the addresses in `allowed`, only a token with that source's read scope, and only while the source is on. For a `SourceModule` of your own, pass the tokens and the enabled sources to `RouterSettings` yourself: the config file accepts only GBrain's own sources.

macOS ties its permissions to one app, so yours asks for Full Disk Access, Contacts and control of Messages itself. Send keys don't move over either: add them again in your app. `KeychainSendStateStore` never waits for macOS to ask for a password, and turns that question off for its whole process. Pass `asksOwner: true` only in a separate command the owner runs at the Mac, as `send-key allow` does, or give `SendService` a `SendStateStore` of your own. To change send settings from your own window, call `admin` on the same `SendService` your server uses, and not on the main thread: it can wait two minutes for Touch ID. Reading Messages needs an app outside the App Store sandbox. [Tests/SecondApp](Tests/SecondApp/Sources/second-app/main.swift) is a small working example.

## Testing on macOS 27

CI builds and tests the helper on a macOS 26 runner (`.github/workflows/apple-helper.yml`), and it isn't a required check yet. Macs that run it may be on macOS 27, so the first owner-asked send on the Mac is the proof that sending works there.
