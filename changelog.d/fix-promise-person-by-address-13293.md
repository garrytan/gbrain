**A promise found in mail goes to the person with that address, not to someone else with the same name.**

### Fixed
- When gbrain finds a promise in a mail, it looks up the other person's address first and uses the name only when no address was given. Of two contacts called Alex Example, each now gets their own promises, and a stranger who signs "Robin" no longer lands on the card of the one Robin you know. (#13293)
- A promise whose address is on no page keeps the address, and `gbrain waiting` lists it there. In the mail's own source, an address in a hand-written page's `email` or `emails` field now counts as well as one in `aliases`.
- A contact you saved twice, with the same name and address, counts as one person, and so do pages you confirmed as one. Two people who share an address stay two, and so do people you recorded as different. When it's unclear, the promise goes to nobody and `gbrain waiting` lists it with its address. A contact you marked as not a person gets no promises.
- With no address, a name that two people share is no longer given to the first of them. `gbrain waiting` lists the promise with the name the mail gave.
- When a later mail in the thread names someone else for the same promise, by another address or only by a name, the promise takes that person's page and address as a whole, and its link to the first person goes away.
- When a remote reader can't open the person's page, `open_loops` shows the address instead, and `learned` leaves the person out. Serious if you share your brain with remote readers: upgrade to the next release.
- Promises already filed under the wrong person are not moved by this update. When a new message arrives in such a thread, an open promise moves only if its address has a page of its own; the fact saved earlier stays on the other person's page.

Contributed by @DaCal90.
