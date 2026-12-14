**`gbrain put` stops before writing if you leave the source ID off the end of the command.**

### Fixed
- A trailing `--source-id` or `--source` without a value now exits with code 2 instead of saving the page in the current source. Omit the flag to use that source. Contributed by @Barack-zero-to-one in #11768.
