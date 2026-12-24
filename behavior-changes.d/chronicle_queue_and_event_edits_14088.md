---
kind: fix
---
On a managed brain, a meeting that was tagged, linked, given a timeline entry or fixed by lint before the nightly run is now read for events, one paid call as for any saved meeting; earlier releases silently dropped it. `gbrain doctor` warns about meetings dropped that way in the last 30 days and names the paid backfill that reads them; nothing is read until you run it. Saving a `life/events/` page with a new `event.what` or `event.when` now changes its line in the day view, and saving a page corrected on an earlier release once more, unchanged, refreshes it.
