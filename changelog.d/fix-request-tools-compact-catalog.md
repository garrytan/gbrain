<!-- behavior-change: request_tools_compact_catalog_gst4958 -->
**Make `request_tools {}` return concise area summaries and tool names by default, cutting the default stdio catalog from 30.6K to 7.1K characters.**

### Changed
- `request_tools {}` now groups visible tools by area with a one-line summary per area and plain tool-name arrays instead of repeating per-tool description objects across all 217 tools, dropping default stdio `gbrain serve` discovery output on a fresh keyless brain from 30,593 characters (6,963 tokens) to 7,089 characters (1,590 tokens) and CLI `gbrain call request_tools '{}'` output from 43,679 to 10,944 characters.
- Added optional `area` and `detail` (`summary` or `full`) parameters to `request_tools` so callers can drill into per-tool one-line summaries for a single area or opt into the full per-tool catalog while keeping `tools` schema fetch, `surface` widening, anti-enumeration guards, and the starter schema budget intact.
- Hardened the remote stdio bridge catalog filter for narrow non-widenable sessions to filter both compact and detailed entries, resolve `{area}` locally without leaking hidden host areas or `did_you_mean` suggestions, and guard Levenshtein typo lookup against oversized inputs.
