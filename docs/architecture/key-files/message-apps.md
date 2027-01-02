# Message apps

How chat apps become pages (`src/core/messages/`). User guide: [WhatsApp in your brain](../../guides/message-apps.md).

- `queue.ts`: one SQLite file per linked number under `~/.gbrain/messages/<app>[-<name>]/`. A message is on disk (`synchronous=FULL`) before the app hears that it arrived. It holds raw arrivals, messages, batches, held groups and the state.
- `save.ts`, `page.ts`, `source.ts`: batches with a fixed request ID go through `CollectorRun.addText` (`src/core/connectors/saving.ts`), so a retry adds a text once. No page is rebuilt from a read. Each number has an owner-only source, found by a hash of its account. The brain also keeps how many batches each queue saved, so an older copy of either is noticed and nothing is added twice or left out. Both keep which pages the owner removed (`gone` there, the table `removed` here), so those stay off after such a return; where the queue can't tell what was on one, it keeps the day's older messages off and names their time. `claimQueue` marks whose queue it is: another brain gets what arrives once its server has it (`moveOn`), and older messages only when its owner sets `pages_from`. A server that gives its lock back stops what it was noting or saving (`over` in `collectors.ts`). `gbrain sync --full` keeps the position (`rereads: false`), because the removed days are in it. A brain without a position for a source it already had (`first_save` in the queue is empty) has lost it, and is treated as if the file were an older copy. `messages.<app>.pages_from` (`keepBack` in `queue.ts`) keeps messages from before a time in the queue.
- `collectors.ts`: runs inside `gbrain serve --http`, holds one lock per number, works only for the brain the messages belong to (`brain` in the queue's file against config `messages.brain`, read each time), starts each collector process and starts it again. `child.ts` is that process; it gets the login's key over standard input and no database address or model key.
- `status.ts`, `report.ts`: what each collector did, as a row for the setup page, and for `gbrain doctor` (`chat_apps`), also on the Rust engine.
- `gap.ts`: compares the last report in the queue's file with the one in the brain, so a disk put back to an old copy is noticed.
- `packages.ts`, `whatsapp/package-list.ts`: the outside client, downloaded at the first link, checked against pinned SHA-512 values, patched so every outgoing stanza passes `whatsapp/gate.ts` and every message is on disk before WhatsApp hears that it arrived, and bundled into one file, because a compiled gbrain finds no packages by name.
- `whatsapp/login.ts`: the login, encrypted. Decrypting a message changes its keys, so each step can be rolled back until the message is on disk, and nobody else reads those keys before that.
- `whatsapp/gate.ts`: refuses every outgoing message and every change of a group, so nothing can be sent.
- `whatsapp/move.ts`: takes over another Baileys program's login and messages (`scripts/move-whatsapp.ts`).
- `src/commands/serve-http-message-connections.ts`: the admin endpoints.

## Tests

`test/messages-whatsapp-collector.test.ts` runs the collector with the real client library against a made-up WhatsApp on
the same machine. The library is an outside package that gbrain downloads when WhatsApp is linked, so the file is
skipped unless `GBRAIN_TEST_WHATSAPP_PACKAGES` names a folder `ensurePackages` (`packages.ts`) has filled. Run it in a
container without a network or keys, and always before the pinned list in `whatsapp/package-list.ts` changes.
