# CA Secretary of State API Fixtures

## Capture Info
- **Date captured:** 2026-02-18 (status.json from live API; ballot measures based on live + enriched)
- **API base:** `https://api.sos.ca.gov/returns/`
- **Auth:** None (fully public)

## Files

### status.json
- **Endpoint:** `/returns/status`
- **Notes:** Returns all 58 counties + `statewide` entry (county: 59). Fixture trimmed to SF + statewide for test brevity.

### ballot_measures_2024.json
- **Endpoint:** `/returns/ballot-measures`
- **Election:** November 2024 General
- **Notes:** Fixture trimmed to 3 representative measures (Props 2, 6, 36)

### sf_measures_2024.json
- **Endpoint:** `/returns/ballot-measures/county/san-francisco`
- **Election:** November 2024 General
- **Notes:** SF-specific measures (Props A, B)

### error_response.json
- **Hand-crafted** -- represents empty response when no active election
- **Notes:** API returns structure with empty arrays/strings between elections

## Known Quirks
- **ALL numeric values are strings** (`"100.0"` not `100.0`, `"18399"` not `18399`)
- Only `county` field (numeric ID) is an actual integer
- `statusFirstReportTimestamp`/`statusLastReportTimestamp` contain `<br />` HTML
- `firstReportTimestamp` format: `YYYYMMDDHHMMSS` (e.g., `"202411052001"`)
- `Reporting` field is a formatted display string with commas/parentheses
- Inconsistent key casing: PascalCase (`Reporting`), camelCase (`yesVotes`), kebab-case (`ballot-measures`)
- `correctionReportnumber` has inconsistent casing (lowercase 'n' vs `reportNumber`)
- County keys use lowercase with hyphens: `san-francisco`, `contra-costa`
- Data only exists during/after elections; returns empty between elections
