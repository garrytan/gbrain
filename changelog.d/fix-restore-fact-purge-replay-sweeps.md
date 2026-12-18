**A restored backup no longer keeps a fact purged after the backup in its chunks and request journal.**

### Fixed
- `gbrain backup restore` replays the purges the brain recorded after its archive. Replaying a fact purge (`gbrain forget <id> --purge`) dropped the fact and rewrote the page bodies and versions, but left the claim in two stores the live purge sweeps: the page's chunks, behind an unsealed text projection that nothing rebuilt, and the stored intent of the write that saved the claim. The restore still reported the replay complete. The replay now deletes those pages' chunks and has the restore rebuild them from the purged bodies, and redacts the request intents that carry the claim, as the live purge does.
