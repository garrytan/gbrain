**gbrain shows its database address only when it can read all of it.**

### Fixed
- `gbrain engine status`, `gbrain db-repair` and `gbrain config` keep the host, port, database and harmless settings such as `sslmode`. Every other setting's value is shown as `***`. An address gbrain can't read with certainty is shown as `<redacted-url>`, so check it in your config file or environment.
