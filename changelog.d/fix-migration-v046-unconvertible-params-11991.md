**An upgrade from a brain older than schema 46 no longer stops at step 46 on one request log entry the JSON cast rejects.**

### Fixed
- Step 46 lifts `mcp_request_log.params` saved as a JSON string holding an object to the object itself. Its filter admitted any string starting with `{`, and one the jsonb cast rejects (malformed text, or a `\u0000` escape: SQLSTATE 22P05) rolled the whole update back, so the upgrade stopped there and no row was converted. When the single update raises a data exception, the step now converts the rows one at a time and leaves each unconvertible string as it is; a second pass changes nothing (#11991).
