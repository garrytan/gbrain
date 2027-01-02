**Slack as yourself: a page says that its message times are in UTC.**

### Fixed
- The page of a day in another time zone than UTC now says "message times in UTC" beside the zone, so nobody takes a time for local time.
- `gbrain sync` for a source whose sign-in is missing or refused answers `connector_auth_required` or `connector_access_denied`, with what to do, instead of `internal_error`.
- `gbrain sources status` shows when such a source last ran. It used to say "has not run since the upgrade".
