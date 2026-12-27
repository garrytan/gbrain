---
important: data-loss
---
**An email thread, event or contact you purged stays out of your brain when it changes at its source.**

<!-- behavior-change: purged_item_stays_gone -->

### Fixed
- `gbrain delete <slug> --purge` kept a page away only while its text stayed the same: a new message in the thread, a moved event or an edited contact brought it back. Now the purge remembers the item too. This holds for Gmail, Google Calendar, Google and Apple contacts, meetings, and GitHub issues and pull requests.
- Purges you made before this version hold too, as long as the page would get its old name, or one that ends in the item's own code as threads and events do. A contact purged earlier can still come back once under a new name; purge it again and it stays away.
- To let one back in: `gbrain pages unpurge <slug>`. The sync names the command each time it skips the item. A page you write for it again under the same name gets its changes as before.
- New messages in a purged thread are not saved either. A page you deleted without `--purge` can still come back with its item.
