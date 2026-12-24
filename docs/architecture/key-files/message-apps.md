# Message apps

How chat apps become pages (`src/core/messages/`). User guide: [WhatsApp and Signal in your brain](../../guides/message-apps.md).

- `queue.ts`: one SQLite file per app under `~/.gbrain/messages/<app>/`. A message is on disk (`synchronous=FULL`) before the app hears that it arrived. It holds raw arrivals, messages, batches, held groups and the state.
- `save.ts`, `page.ts`, `source.ts`: batches with a fixed request ID go through `append_page`, so a retry adds a text once. No page is rebuilt from a read. Writes are bound to the source's incarnation.
- `collectors.ts`: runs inside `gbrain serve --http`, holds one lock per app, works only for the brain the messages belong to (`brain` in the queue's file against config `messages.brain`, read each time), starts each collector process and starts it again. `child.ts` is that process; it gets the login's key over standard input and no database address or model key.
- `gap.ts`: compares the last report in the queue's file with the one in the database (`messages.<app>.last_report`), so a disk put back to an old copy is noticed.
- `packages.ts`, `whatsapp/package-list.ts`: the outside client, downloaded at the first link, checked against pinned SHA-512 values, patched so every outgoing stanza passes `whatsapp/gate.ts` and every message is on disk before WhatsApp hears that it arrived, and bundled into one file, because a compiled gbrain finds no packages by name.
- `whatsapp/login.ts`: the login, encrypted. Decrypting a message changes its keys, so each step can be rolled back until the message is on disk, and nobody else reads those keys before that.
- `whatsapp/gate.ts`, `outbox.ts`: the only messages that may leave are the ones `gbrain messages send` put into the outbox, and only to whom he named; the only change is the one group `gbrain messages group` put there, with exactly its members. What was cut off stays `unknown` and is never repeated.
- `whatsapp/sending.ts`: sends one waiting message or creates one group at a time, and keeps WhatsApp's answers and receipts.
- `whatsapp/move.ts`: takes over another Baileys program's login, record of sent messages and messages (`scripts/move-whatsapp.ts`).
- `signal/program.ts`: signal-cli, one pinned file, downloaded at the first link and checked before it is unpacked.
- `signal/collector.ts`: links it and runs it. signal-cli writes each message as a line straight into `arrived-<queue's ID>-<n>.jsonl` next to the queue, so nothing is lost when gbrain ends first; lines go into the queue in one transaction with the place reached in the file. The queue's ID is also in the login's path (`login/<ID>`), so a folder that was put back never mixes two queues. Two programs never run on one login: a process whose arguments name that path is ended before a new start and before its file is read to the end. Its log says whether it is connected.
- `signal/read.ts`: one line of signal-cli as a message.
- `src/commands/serve-http-message-connections.ts`: the admin endpoints.

## Tests

`test/messages-signal.test.ts` runs the real collector process with `test/helpers/made-up-signal-cli.ts`, which answers like
signal-cli 0.14.11. Before the pinned version changes, check its arguments, answers and log lines against the real program
in a container without a network.

`test/messages-whatsapp-collector.test.ts` runs the collector with the real client library against a made-up WhatsApp on
the same machine. The library is an outside package that gbrain downloads when WhatsApp is linked, so the file is
skipped unless `GBRAIN_TEST_WHATSAPP_PACKAGES` names a folder `ensurePackages` (`packages.ts`) has filled. Run it in a
container without a network or keys, and always before the pinned list in `whatsapp/package-list.ts` changes.
