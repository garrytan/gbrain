**Saving a page no longer reads through every kept write request and old page version of a big brain.**

### Fixed
- Before a page save drops a fact that GBrain extracted on its own, it checks whether someone stood behind that fact. For that it read every request the brain keeps and the text of every stored version of the page. Both checks now use an index. On a made-up brain with 1,000,000 requests the first one reads 82 blocks (8 kB each), 150,663 before; the second one reads 1 block for a page with 200 versions, 1,402 before.
- The list of refused writes (`gbrain repair failed-writes`, `gbrain doctor` and the upkeep) and the recent failures in `gbrain sources writer status` find their rows through an index too. Without it, a brain with few failures read all its requests to look for more.

### Upgrade
- The upgrade builds three small indexes (migration v367). On Postgres they are built without blocking reads or saves. The last one reads every stored page version twice: 5.6 minutes for about 600,000 made-up versions (2.6 GB) on a disk with 125 MB/s and 3,000 reads a second, with no save slowed by more than 0.3 seconds; a small brain takes about a second. A GBrain that is already running keeps answering and saving meanwhile; one that starts on the new version waits until the indexes are built and says so. An interrupted build is finished by the next `gbrain upgrade` or `gbrain apply-migrations --yes`. Everything also works without the indexes, only slower.
- To skip that wait on a very big brain, build the last index while the old version is still running, and wait until this statement has finished before you start the new version. The upgrade then finds the index and goes on at once. Started earlier, the new version holds up page saves until the build ends, and Postgres can cancel the build:
  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS page_versions_facts_fence ON page_versions(page_id,id)
    WHERE compiled_truth IS NOT NULL AND (strpos(compiled_truth,'gbrain:facts:')>0 OR strpos(COALESCE(timeline,''),'gbrain:facts:')>0);
  ```
