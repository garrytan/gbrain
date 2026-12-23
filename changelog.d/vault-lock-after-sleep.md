**A save that was interrupted by sleep no longer brings back an old or removed key.**

### Fixed
- If the computer slept, or GBrain was paused, for more than a minute in the middle of saving a key or a login, another GBrain process could save in the meantime. When the first one woke up, it wrote its older copy over the newer one: a replaced key came back, and so did a removed one. GBrain now checks right before writing that it still holds the lock. If not, it changes no key and says so. A refreshed Google token is saved again on top of the newer copy, unless a newer refresh is already there.
