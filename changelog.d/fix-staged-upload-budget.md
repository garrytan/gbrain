**Large staged uploads get the maintenance preparation budget so slow machines do not fail them at 30 s.**

### Fixed
- A remote `put_page` from a staged upload now prepares under the 120 s maintenance budget instead of the 30 s foreground cut, so a slow host does not end the commit as `preparation_stalled` after two attempts.

<!-- behavior-change: staged_upload_preparation_budget -->
