**A promise found in mail goes to the person with that address, not to someone else with the same name.**

### Fixed
- When gbrain finds a promise in a mail, it looks up the other person's address first and uses the name only when no address was given. Of two contacts called Alex Example, each now gets their own promises, and a stranger who signs "Robin" no longer lands on the card of the one Robin you know. (#13293)
- A promise whose address is on no page keeps the address, and `gbrain waiting` lists it there. An address in a hand-written page's `email` or `emails` field now counts as well as one in `aliases`.
- With no address, a name that two people share is no longer given to the first of them. `gbrain waiting` lists the promise with the name the mail gave.
- Remote readers see the address instead of a page they can't open, in `open_loops` and `learned`.
- Promises already filed under the wrong person are not moved by this update. When a new message arrives in such a thread, an open promise moves only if its address has a page of its own; the fact saved earlier stays on the other person's page.

Contributed by @DaCal90.
