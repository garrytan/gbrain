**A database connection that drops mid-command no longer makes gbrain queue a job twice, pay a model twice, lose a paid answer or leave an import's links out.**

### Fixed

- `gbrain jobs submit` and every other job submission check what became of the first attempt before trying again. If the job was queued you get its id; if the database stays away, the command stops with `write_outcome_unknown` and names the job to look up.
- Timeline extraction stores the model's answer before it writes events, so a failed write is repeated with that answer instead of a second paid call, and two differently worded versions of one event no longer end up on the timeline.
- `gbrain enrich` keeps the model's text through a dropped connection, also while a spending cap records the cost, and repeats only the save. It checks inside every save that the pages it read may still be used and that no purge changed them. A page the model had nothing to say about is not paid for again for 7 days unless you pass `--force` or use another model.
- If gbrain can't tell whether a paid call's result was saved, it stops asking about that page by itself. `gbrain chronicle-backfill` or `gbrain enrich --thin --force` asks again once you agree to pay.
- `gbrain import` repeats a page, image or code save that lost its connection with the embeddings it already paid for. If the database stays away longer, a background import stops with `write_outcome_unknown` instead of paying again by itself; a later `gbrain sync` still pays again for that one file. With `--no-embed` it also looks again before it reports a dropped connection as a failed Markdown file. Any repeated import builds the links an interrupted one left out.
- Purging a fact or permanently deleting a page also clears stored model answers that quote it, and a purge that runs while the model reads a page keeps that call's events off the timeline. Restart every running gbrain process after the upgrade, because older versions don't know these records.
