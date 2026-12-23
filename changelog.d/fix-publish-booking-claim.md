**`gbrain publish` leaves booking codes in the page and changes no word because of them.**

### Changed
- A booking code such as "Confirmation: ABC123" now stays in the published page. The command used to replace some codes with "on file" and miss others: "Confirmation number: ABC123" became "Confirmation: on file: on file: ABC123", so the page looked safe and wasn't.
- The command and the publish skill no longer promise to remove booking codes. They say "The text of the page is published as it is. Read it before you share it."

### Fixed
- Ordinary words such as "conference", "confidential" and "Confirmation: pending" are no longer changed.

Frontmatter, the timeline, facts and takes, comments, citations and links inside the brain are still removed.

**Before you publish a page about a trip or a booking,** take out any code you don't want to share. If you already shared such a page, open it and look for the code. Pages you already published don't change until you publish them again.

Reported by @DaCal90 in #13389.

<!-- behavior-change: publish_keeps_booking_codes_13389 -->
