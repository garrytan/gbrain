**`gbrain publish` no longer says a booking code is "on file" while the code still stands beside it.**

### Fixed
- "Confirmation number: ABC123" became "Confirmation: on file: on file: ABC123", so the page looked safe and wasn't. The words "on file" are gone. Where the command removes a code, only the label stays.
- Ordinary words such as "conference", "confidential" and "Confirmation: pending" are no longer changed.
- The command and the publish skill no longer promise to remove booking codes. They say "GBrain masks some codes, but not all. Read the page before you share it."

A code of letters only that is written in small letters, with or without a first capital ("Confirmation: qxkrtn"), or in capitals right after CONF ("CONFQXKRTN") looks like a word, so it now stays in the page. Every other code the command removed before is still removed.

**If you shared a page about a trip or a booking,** open it and look for the code. Pages you already published don't change. Publish the page again after you take the code out.

Reported by @DaCal90 in #13389.
