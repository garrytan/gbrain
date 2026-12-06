**A `--since` before year 1 or too large for a date is refused as bad input instead of failing with an internal error.**

### Fixed
- `--since` now refuses an instant before 0001-01-01 with its usual `--since: could not parse …` message. A relative age past the date range (`99999999999999d`) failed with a bare `Invalid Date`, and one that lands before year 1 (`800000d`) reached the database as a signed year and failed there with `internal_error`. This covers `gbrain agent logs`, `gbrain access log`, `gbrain access who-read`, `gbrain beliefs changes` and `gbrain repair file-drift`.
- `gbrain agent logs` reports a `--since` it cannot parse as `invalid_params` with a usage hint, as `gbrain access log` does, instead of `internal_error` with a `gbrain doctor` suggestion.
