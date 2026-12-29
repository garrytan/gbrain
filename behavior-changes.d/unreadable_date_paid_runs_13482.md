---
kind: fix
---
Commands that pay for a date range now stop when the date is blank or can't be read, before any work starts, and show a date that works: gbrain chronicle-backfill (--since, --dated-since), gbrain dream --phase synthesize (--date, --from, --to), gbrain extract-conversation-facts (--since) and its background job (sinceIso). Before, a date such as "last week" or 2026-13-45, or a blank value from an unset script variable, could count as no limit, so the run took every page, transcript or conversation. A date without a year, such as "March 1", is refused too, because it was read as a date in 2001; gbrain dream still takes only YYYY-MM-DD. Other dates that worked before still work, and all of these except gbrain dream also take an age such as 7d.
