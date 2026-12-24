# WhatsApp in your brain

Link your WhatsApp once, and gbrain saves your conversations as pages: one page per chat and day. It runs inside
`gbrain serve --http` on a server that is always on, as a linked device like WhatsApp Web. Signal and iMessage follow.

**Say to your agent:** *"Send Alice Example on WhatsApp: I'm running ten minutes late"* — *"Did my WhatsApp message to
Alice arrive?"* — *"Create a WhatsApp group called Bike trip with Alice and Charlie."* These run `gbrain messages send`,
`show` and `group`. *"What did Alice write about the lease?"* searches the saved pages.

## Link it

Your setup page starts the link and shows a QR code or a code to type on your phone (WhatsApp → Settings → Linked
devices). The admin endpoints below do the same. The first link downloads the WhatsApp client, about 50 packages from
npm, each checked against a checksum in gbrain's source code. Nothing is downloaded before you link.

From then on every message is saved: who wrote it, when, and in which chat. Photos and other files are named, not
stored. An edit or a deletion adds a line, and the first text stays.

**Groups:** a group's messages are saved once you have written in it, including what was said before. To save every group:

```bash
gbrain config set messages.whatsapp.groups all
```

**Where the pages go:** into a source of their own, `whatsapp`. To use another one:
`gbrain config set messages.whatsapp.source <source id>`.

## What gbrain sends

gbrain sends nothing by itself: no read receipts, reactions, "typing" or automatic answers. One command sends one text:

```bash
gbrain messages send whatsapp --to +15550001111 --text-file message.txt --id approval-17 --json
gbrain messages show whatsapp --id approval-17 --json
```

- **You approve what your agent writes.** It shows you the exact text and who gets it, and sends only once you have approved
  exactly that; for a group, the exact name and people. Text you wrote yourself, word for word, needs no extra step. The
  command's help tells every agent so. gbrain itself can't tell whether you were asked: whoever can run commands on the
  server can send.
- It goes into a group only once you have written there, or when you created the group with `gbrain messages group`.
- The text goes out exactly as it is in the file.
- The same `--id` never sends twice; it returns what became of the first message.
- Only the person or group you name gets it, also when a phone asks for a message again. If WhatsApp knows the number under
  another one, nothing is sent and the result names it.
- Exit code 0: sent. 1: not sent. 3: it may have been sent, so look at the chat before you send it again.
- `show` also says when the message was delivered and read.
- The command works only on the server itself. No MCP tool and no web address can send.

### Chats and drafts

For an app on the same machine that shows your chats and lets you answer. Every answer is one JSON object with `api: 1`.

```bash
gbrain messages chats whatsapp --json                         # newest chat first, and the open drafts
gbrain messages read whatsapp --chat 15550001111@s.whatsapp.net --json
gbrain messages draft whatsapp --to +15550001111 --text-file message.txt --id draft-1 --by "Helper" --json
gbrain messages send whatsapp --to +15550001111 --text-file message.txt --id approval-19 --draft draft-1 --json
gbrain messages decline whatsapp --draft draft-1 --json
gbrain messages cancel whatsapp --id approval-19 --json
```

- **A draft sends nothing.** `send --draft` sends it only if it is still open and still has exactly the recipient and text
  you give, so an approval counts for nothing once an agent has changed the draft. `--edited` allows another text, for when
  you changed it yourself. A draft gives one message at most; it is open again only if nothing went out.
- **`cancel`** makes an ID unusable, so a request that arrives late can't send any more. What is on its way stays as it is.
- **`chats` and `read`** show messages until 30 days after they were saved on a page; older ones are on the pages.
  `connection` says whether collecting works; after `report_good_until` nobody has reported any more, so the server may be stopped.
- `code` says why something failed: `not_connected`, `no_connection_now`, `no_account`, `other_number`, `group_not_joined`,
  `draft_changed`, `draft_closed`, `cancelled`, `refused`, `id_used`.

### Creating a group

`gbrain messages group` creates one group with the people you name, and writes nothing in it:

```bash
gbrain messages group whatsapp --name "Bike trip" --member +15550001111 --member +15550002222 --id approval-18 --json
```

- `chat` in the result is the group's chat ID, for `send --to`.
- The same `--id` never creates a second group. If WhatsApp doesn't confirm it, the result stays `unknown` (exit code 3):
  look in WhatsApp before you try again under a new ID.
- If one of the numbers has no WhatsApp account, or WhatsApp answers with another number, no group is created. If WhatsApp doesn't let somebody be added, the group
  exists without them and `message` names them.

## One brain per machine

The messages belong to the brain that was running when you linked. A server with another brain, such as
`gbrain --brain <name> serve --http`, leaves them alone and shows `other_brain`. To save them in that brain from then on, run
the command in that server's log (`gbrain config set messages.brain <id>`) there. You need it too after starting over with
a new, empty brain. The brain's ID is in `queue.sqlite`, so a restored copy still belongs to it.

## When something stops

`GET /admin/api/v1/message-connections` shows each app as `working`, `failing`, `needs_you` or `off`, with a reason.
gbrain retries everything it can by itself. `needs_you` means the link has to be made again: turn the app off, then link it.

No message is confirmed to WhatsApp before it is on this machine's disk, and it stays there for 30 days after its page
was saved. Queue and login are in one file, `~/.gbrain/messages/whatsapp/queue.sqlite`. The login in it is encrypted; its
key is in the [credential vault](credential-vault.md). A message that WhatsApp never makes readable for this device leaves a
line in its chat after 24 hours.

**Backups:** keep `queue.sqlite` in them, because messages of groups you haven't written in are nowhere else. Copy it with
`sqlite3 queue.sqlite ".backup <target>"`, and leave out `credentials.json`, which holds the key. After a restore, what
arrived in those groups since the copy is missing. gbrain notices that, and `possible_gap` in the list of apps says from when
to when for 30 days.

**Turning it off** ends the link at WhatsApp and deletes the login. Your saved pages stay.

## Endpoints

All need an admin session; the POSTs also need the CSRF token and an `Idempotency-Key`.

| Call | What it does |
|---|---|
| `GET /admin/api/v1/message-connections` | The state of every app |
| `POST /admin/api/v1/message-connections/whatsapp/pairing` | Starts a link: `{"method":"qr"}` or `{"method":"phone_code","phone":"15550001111"}` |
| `GET /admin/api/v1/message-connections/whatsapp/pairing` | The open link with its code |
| `POST /admin/api/v1/message-connections/whatsapp/pairing/cancel` | Ends the open link: `{"id":"…"}` |
| `POST /admin/api/v1/message-connections/whatsapp/off` | Turns the app off |

## Moving from another Baileys program

`scripts/move-whatsapp.ts` takes over the login of another program, the messages it wrote down and its record of what it
sent and which groups it created (`--sent`), without a new link. An ID that program used doesn't send or create again.
Stop that program for good first: two programs on one login lose messages.
