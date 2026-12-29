**Two tests no longer fail by chance on a busy machine.**

### For contributors
- The test that counts what a first contacts sync asks of the database takes the smaller of two syncs, because GBrain's background work sometimes needs one more round. The memory check's tests wait up to 30 seconds for an answer instead of the 150 ms a live turn gives it, except where a test is about that time.
