**A promise found in mail goes to the person with that address, a tagged meeting still becomes timeline events, and a corrected event is right in the day view.**

### Fixed
- **Promises go by address.** When gbrain finds a promise in a mail, it looks for the page with the other person's address first. Of two contacts called Alex Example, each now gets their own promises, and a stranger who signs "Robin" no longer lands on the card of the one Robin you know. A name alone still finds a page, unless two people share it: then nobody is named. Promises already filed under the wrong person don't move. (#13293)
- **A private contact's page isn't named to a remote reader** in `open_loops` and `learned`. The address from the mail is shown instead.
