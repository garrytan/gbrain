# SF Elections SODA API Fixtures

## Capture Info
- **Date captured:** 2026-02-18 (from live SODA API)
- **API base:** `https://data.sfgov.org/resource/`
- **Auth:** None

## Files

### ballot_props_2024.json
- **Endpoint:** `88s2-6ua9.json?$where=year='2024'&$limit=10`
- **Election:** March 5, 2024 Primary
- **Notes:** Fixture trimmed to 3 measures (Props A, B, C). November 2024 props may not be in this dataset yet.

### error_response.json
- **Hand-crafted** -- SODA error response format
- **Notes:** SODA returns `{"error": true, "message": "...", "data": {...}}` on invalid queries

## Known Quirks
- `vote_counts_yes`/`vote_counts_no` are **comma-formatted strings** (`"158,391"` not `158391`) -- must strip commas before parsing
- `percent_vote_yes`/`percent_vote_no` are **decimal fraction strings** (0.0-1.0 scale), not percentages
- `pass_fail` uses single-letter codes: `"P"` = passed, `"F"` = failed
- `voter_information_pamphlet` is a nested object `{"url": "..."}`, not a flat string
- `percent_required_to_pass` is a human-readable string like `"66 2/3%"` or `"50%+1"`
- `date` is ISO 8601 timestamp string with `.000` milliseconds
- Year filtering uses `$where=year='YYYY'` (not `date_extract_y()`)
- Some descriptions have encoding corruption (mojibake from UTF-8/Windows-1252 mismatch)
