---
important: regression
---
**Safety alerts that can't be handed over no longer hold up a family's other requests, and an alert already saved as a card no longer needs disk space for a second copy.**

### Fixed
- When dozens of safety alerts were stuck and the parent's program was slow to refuse them, `gbrain relay listen` handled nothing else: chore cards, star balances and even a new alert waited for minutes. Requests that need no parent no longer wait for any card, stuck alerts take turns with the other cards, and a new alert goes first. The parent's program is still started for one card at a time, unless one takes longer than 2 seconds.
- When the disk with the cards was full, an alert whose card was already saved wasn't handed over, and each try left a `.tmp-` file behind. The saved card is now handed over, with its older answer time, and nothing is left behind.
- `gbrain doctor` (`relay_parent_cards`) said `ok` for a child device whose token had expired if an older token with a later end was never revoked. It now goes by the token the device used last.

### Known limits
- `gbrain doctor` still says `ok` if the old token is revoked before the device has used the new one. Put the new token on the device first, and then revoke the old one.
- The relay's own database is on the same disk by default. If the relay can't write to it either, every alert waits until the disk has space again. This was already so.
- A card that was never saved still waits until the disk has space again.

Contributed by @DaCal90
