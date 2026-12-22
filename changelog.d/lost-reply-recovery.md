**A database connection that drops mid-command no longer makes gbrain queue a job twice, pay a model twice, lose a paid answer or leave an import's links out.**

### Fixed

- `gbrain jobs submit` and every other job submission check what became of the first attempt before trying again. If the job was queued you get its id; if the database stays away, the command stops with `write_outcome_unknown` and names the job to look up.
- Timeline extraction stores the model's answer before it writes events, so a failed write is repeated with that answer instead of a second paid call, and two differently worded versions of one event no longer end up on the timeline.
- `gbrain enrich` keeps the model's text through a dropped connection and repeats only the save.
- If gbrain can't tell whether a paid call's result was saved, it stops asking about that page by itself. `gbrain chronicle-backfill` or `gbrain enrich --thin --force` asks again once you agree to pay.
- `gbrain import` looks again before it reports a dropped connection as a failed file, and a repeated import builds the links an interrupted one left out.
- Purging a fact now also clears stored model answers that quote it.
