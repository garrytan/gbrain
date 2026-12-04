**Isolate GBRAIN_HOME in shard-60 persistence and starter-pack tests so local writer credentials never leak across tests.**

### Fixed
- Isolate `GBRAIN_HOME` in `test/correct-rules-c2-followup.test.ts` (both across the suite and around its stdio local-writer registration) and `test/derived-origin-carry-private.test.ts` so snapshot-restored PGLite runs no longer write shared local-writer credential files into the shard home directory.
- Isolate `GBRAIN_HOME` for the `request_tools` stdio and HTTP suite in `test/mcp-starter-packs.test.ts` so `list_skills` and other starter-pack checks stay immune to stale local-writer registrations from preceding tests in the same shard.
