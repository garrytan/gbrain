**Groundwork for collecting WhatsApp, Signal and iMessage: messages wait on disk until they are on a page.**

### Added
- A store for chat messages that a collector fills before the app hears that a message arrived. New messages are added to a page per chat and day; no page is rebuilt from a read. A failed write is tried again without an end, a repeat adds nothing twice, and there is no limit per chat. Messages of a WhatsApp group you have never written in wait on disk; once you write there, all of them are saved (`messages.whatsapp.groups all` saves every group at once). Nothing uses it yet: the WhatsApp collector comes next.

### Fixed
- An iMessage day no longer disappears from search because somebody wrote "verify you are human" or "access denied" in it. GBrain's check for scraped error pages now skips chat pages.
