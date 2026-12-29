---
kind: action
---
A take that says "by 2027-03-15" now has that day as its deadline, and "before 2027-03-15" the day before. Before, such a day was read as the end of its year or the end of the year before, and that date was stored as if the claim had stated it. A claim with a date gbrain can't read, such as "by 2027/03/15", now has no deadline instead of a guessed one. To correct deadlines that are already stored, run `gbrain takes horizon scan`, which only lists what would change or go, then `gbrain takes horizon scan --apply`. Deadlines you set yourself are not touched.
