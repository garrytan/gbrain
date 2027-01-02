# WhatsApp in your brain

Link your WhatsApp once, and gbrain saves your conversations as pages: one page per chat and day. It runs inside
`gbrain serve --http` on a server that is always on, as a linked device like WhatsApp Web. It only reads: gbrain sends
no messages, read receipts, reactions or "typing".

WhatsApp doesn't offer this officially. It can end the link, or block an account for a time or for good.

**Say to your agent:** *"What did Alice write about the lease?"* or *"What did we agree on in the Bike trip group last
week?"* It finds the saved pages with its usual search.

## Link it

Your setup page starts the link and shows a QR code or a code to type on your phone (WhatsApp → Settings → Linked
devices). The admin endpoints below do the same. The first link downloads the WhatsApp client, about 50 packages from
npm, each checked against a checksum in gbrain's source code. Nothing is downloaded before you link.

From then on every message is saved: who wrote it, when, in which chat, and which message it answers. Photos and other
files are named, not stored. An edit or a deletion adds a line, and the first text stays. A name you haven't saved in
your phone comes with the last four digits of its number, because anyone can call himself anything.

**Groups:** a group's messages are saved once you have written in it, including what was said before. A reaction or a
vote doesn't count. To save every group:

```bash
gbrain config set messages.whatsapp.groups all
```

**Beside another program that saves WhatsApp already:** both can be linked at once. Set this before you link, and gbrain
collects everything without writing pages:

```bash
gbrain config set messages.whatsapp.pages_from later
```

Once the other program has stopped writing pages, give the time of its last message, such as `2027-01-09T18:00:00Z`. What
arrives from then on goes onto pages. What arrived before, the phone's history included, stays in the queue: agents don't find them, `kept_back` and
`gbrain doctor` count them, and nothing deletes them. `gbrain config unset messages.whatsapp.pages_from` puts all of them on
pages. `bun scripts/move-whatsapp.ts --compare <folder of .jsonl files>` counts per day what only one of the two has.

**Where the pages go:** into a source of their own, `whatsapp`, which gbrain makes with the first message. Only you and
your own agents read it until you share the source. `gbrain sources` lists, renames, shares and archives it like any other.
While it is archived, new messages wait on disk.

**An agent that connects with a key** finds the chats only if its key belongs to the brain's owner. Otherwise its search
comes back empty, although the messages are saved. Do this once, and only for an agent of your own, because it then reads
everything you may read:

```bash
gbrain access member add me
gbrain access owner set me
gbrain auth rescope --token my-agent --member me
```

For an app that signs in itself (an OAuth client), the last line is
`gbrain auth rescope --client <its client ID> --member me --read-shared on`; a key with a source list of its own needs
`--read-shared on` too. `gbrain access check --token my-agent` (or `--client <its client ID>`) names `whatsapp` under "Reads
now" once it is right.

`gbrain access owner` says whether the brain has an owner already; then only the last command is needed, with that name.

**Two numbers:** link the second one under a name, such as `whatsapp:work`. It gets a link, a source (`whatsapp-work`) and a
state of its own. A new phone number is linked the same way; the pages of the old one stay.

## One brain per machine

The messages belong to the brain that was running when you linked. A server with another brain, such as
`gbrain --brain <name> serve --http`, leaves them alone and shows `other_brain`. To save them in that brain from then on, run
the command in that server's log (`gbrain config set messages.brain <id>`) there. You need it too after starting over with
a new, empty brain. If the first brain's server goes on running, give that brain another ID (`gbrain config set messages.brain <any other word>`), or
both take the messages. The brain's ID is in `queue.sqlite`, so a restored copy still belongs to it.

**The new brain gets what arrives once its server has the app.** Only that brain's owner can read it, until he shares the
source. Older messages are on none of its pages: they stay on this machine, and `kept_back` and `gbrain doctor` count them. To add
them too, if everyone who may read the source there may read them, run this in the new brain:

```bash
gbrain config set messages.whatsapp.pages_from 2000-01-01T00:00:00Z
```

That brings the messages of the last 30 days and the ones that were on no page yet, without the days whose page you deleted.

**On the Rust engine** gbrain doesn't collect WhatsApp yet: after `gbrain engine move` no new message is
saved. `gbrain doctor` says so, and the move itself doesn't yet. `gbrain engine back` starts it again.

## When something stops

`GET /admin/api/v1/message-connections` shows each linked number as `working`, `failing`, `needs_you` or `off`, with a
reason, and `gbrain doctor` warns (`chat_apps`). gbrain retries everything it can by itself. `needs_you` means that only you
can fix it, mostly by linking the phone again.

**While a part of your older chats can't be fetched,** new messages go on arriving and being saved. `failing` with "Part of the
chats from before the link could not be fetched" names it, and gbrain goes on trying.

**gbrain never reconnects in a loop.** Each time WhatsApp ends the connection soon, the pause before the next try doubles, up
to 15 minutes. After 12 in a row gbrain stops, shows `turned_away`, and looks once a day. Restarting the server doesn't
start the count over. `POST /admin/api/v1/message-connections/whatsapp/on` tries again at once. Messages wait at WhatsApp
meanwhile. When WhatsApp has ended the link or blocked the account, gbrain doesn't try again at all (`logged_out`) and
waits until you link the phone again.

No message is confirmed to WhatsApp before it is on this machine's disk, and it stays there for 30 days after its page
was saved. Queue and login are in one file, `~/.gbrain/messages/whatsapp/queue.sqlite` (`whatsapp-work` for a second number).
The login in it is encrypted; its key is in the [credential vault](credential-vault.md). A message that WhatsApp never makes
readable for this device leaves a line in its chat after 24 hours.

**If you delete a day's page,** it stays deleted, and what arrives later that day goes onto a page of its own. You can still
restore the first one. gbrain remembers the deletion from its next save on, within five minutes (an hour with more than 500
pages), in the brain and in `queue.sqlite`. So the day also stays off the pages when you put back an older copy of one of them.

**Backups:** `gbrain backup create` names `queue.sqlite` and leaves it out. Keep a copy from the same moment with the backup,
because messages of groups you haven't written in are nowhere else:

```bash
sqlite3 ~/.gbrain/messages/whatsapp/queue.sqlite ".backup whatsapp-copy.sqlite"
```

To put it back, stop gbrain, and then:

```bash
mkdir -p ~/.gbrain/messages/whatsapp
sqlite3 ~/.gbrain/messages/whatsapp/queue.sqlite ".restore whatsapp-copy.sqlite"
```

Link the phone again afterwards: a login from a copy is out of date, and WhatsApp may refuse it. What arrived in those groups
since the copy is missing. gbrain notices that, and `possible_gap` says from when to when for 30 days. It also names
messages of a day whose page you deleted: an older copy doesn't know whether they were on that page, so they stay off.

After `gbrain backup restore` of the brain alone, gbrain puts what was saved since that backup onto its pages again, from
`queue.sqlite`, for up to 30 days back. If you had shared the source, share it again: it comes back readable by you and your
own agents only. If the backup is from before you linked WhatsApp, the restored brain doesn't know that the messages are its own: it shows
`other_brain` and saves none of them until you run the command that its server's log names, and restart the server. It then
saves what arrives from there on; the command under "One brain per machine" adds the older ones.

**Moving to another server:** turn WhatsApp off, take `~/.gbrain/messages` along, and link it there.

**Turning it off** ends the link at WhatsApp and deletes the login. Your saved pages stay.

## Endpoints

All need an admin session; the POSTs also need the CSRF token and an `Idempotency-Key`. For a second number, write
`whatsapp:<name>` in place of `whatsapp` (any name except `default`).

| Call | What it does |
|---|---|
| `GET /admin/api/v1/message-connections` | The state of every app and number |
| `POST /admin/api/v1/message-connections/whatsapp/pairing` | Starts a link: `{"method":"qr"}` or `{"method":"phone_code","phone":"15550001111"}` |
| `GET /admin/api/v1/message-connections/whatsapp/pairing` | The open link with its code |
| `POST /admin/api/v1/message-connections/whatsapp/pairing/cancel` | Ends the open link: `{"id":"…"}` |
| `POST /admin/api/v1/message-connections/whatsapp/off` | Turns the app off |

## Moving from another Baileys program

`scripts/move-whatsapp.ts` takes over the login of another program (`--login`) and the messages it wrote down (`--raw`),
without a new link. Stop that program for good first: two programs on one login lose messages.
