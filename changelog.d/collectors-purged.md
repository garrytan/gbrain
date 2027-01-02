**A page of a service that gbrain reads by itself stays that service's page when an agent saves it without its header, and stays away once you removed it for good.**

- The next update from the service goes on the page, beside what was written there, instead of being turned down.
- A page that you removed for good isn't made again when it had been saved without its header, or when its older versions were pruned. Pages of calendar events and contacts that had lost their header stay away too.
- A page that you put where you had deleted the service's stays yours.

On the Rust engine gbrain doesn't read such services yet, and that follows in its own change. Adding one there is refused with the reason. If you moved a brain that has one, `gbrain doctor` names it and says that nothing new comes into it.
