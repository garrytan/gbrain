**Three cases beside a running import now finish by themselves: a save somebody rebased, a fact saved with `memory_write`, and a correction's rule.**

### Fixed
- After an interrupted `gbrain sources refresh`, a page saved meanwhile whose commit got a new id, from `git pull --rebase` or an amended message, no longer stops recovery and every new save. GBrain sees that the checkout still holds the same change. If it doesn't, the recovery text now also names the `git merge --no-edit` that works when the lines have parted. Reported by @DaCal90.
- `memory_write` refused because the person's page was still being imported can be repeated with the same `idempotency_key`, and then saves the facts once. Until now that key stayed refused for good, and the answer asked for a new request id, which the tool doesn't take. Other facts under the same key are still refused. Reported by @DaCal90.
- A correction made while the page was being imported puts its rule in force once the import has saved its fact: `gbrain correct resume <receipt_id>` finishes it instead of ending `conflicted` over GBrain's own save. Reported by @DaCal90.
