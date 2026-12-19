**`get_backlinks` refuses a malformed `type` selector instead of reading it as omitted.**

### Fixed
- The shared `get_backlinks` type parser returned "no filter" for every supplied value that was not a string, so a direct call of the edge mode or of `group: "page"` with `type: ["person"]`, `false` or `{}` read every referrer as if `type` were omitted. It now answers `invalid_params` before any read, as it already did for a blank string; omitting `type` or passing `null` still selects every referrer type (#12090).
