<!-- behavior-change: request_tools_compact_catalog_gst4958 -->
**Make `request_tools {}` return concise area summaries and tool names by default, cutting the default stdio catalog from 30.6K to 7.1K characters.**

### Changed
- `request_tools {}` now groups visible tools by area with a one-line summary per area and plain tool-name arrays instead of repeating per-tool description objects across all 217 tools, dropping default stdio discovery output from 30,593 characters (6,963 tokens) to 7,089 characters (1,590 tokens) and CLI `gbrain call request_tools '{}'` output from 43,679 to 10,944 characters.
- Added optional `area` and `detail` (`summary` or `full`) parameters to `request_tools` so callers can drill into per-tool one-line summaries for a single area or opt into the full per-tool catalog while keeping `tools` schema fetch, `surface` widening, anti-enumeration guards, and the starter schema budget intact.
- Updated the remote stdio bridge catalog filter so narrow non-widenable sessions filter both string tool names and detailed tool entries cleanly.
