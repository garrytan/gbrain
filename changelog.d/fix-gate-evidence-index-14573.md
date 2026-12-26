**Saving a large page no longer waits while Postgres reads the whole write journal.**

### Fixed
- Before it saves a large page, GBrain checks which of its versions wrote to the brain in the last seven days. On default Postgres settings that check could read the whole journal of saves twice, and on a busy machine the save was cut off while it waited. It now reads the last seven days only, through the indexes that exist for this. No migration and no change to settings is needed. (#14573)
