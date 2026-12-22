---
kind: fix
---

Saved facts of kind `event` with the same wording are now told apart by date. Mentions at most 60 days apart count as one event, shown with its earliest date, in recall, query, the entity card and learned; a longer gap makes a second event, so a yearly audit is one fact per year. Before, every repeat was merged into the first one, whatever its date. An identical event that really happens again within 60 days, such as a weekly or monthly one, still counts as one, as before. Each day's mention is stored as its own row, so `remember` answers `inserted` rather than `duplicate` for a repeat on another day, and `gbrain repair duplicate-facts` does not retire those rows. `gbrain forget` removes every fact with that wording about the same entity, including events more than 60 days apart. Existing facts are not rewritten, so a repeat that was merged away earlier stays merged unless its conversation is extracted again. There is nothing to run.
