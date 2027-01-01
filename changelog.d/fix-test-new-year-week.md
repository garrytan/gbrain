**Two of gbrain's own tests no longer fail in the first days of January.**

### Fixed
- The tests for retried writes worked out the name of the log's week with the calendar year, so they looked in the wrong file on January 1-3, 2027. They ask gbrain for the name now. Nothing in gbrain itself was wrong.
