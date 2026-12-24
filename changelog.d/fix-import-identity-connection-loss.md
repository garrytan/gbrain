**A save whose identity check loses its database connection is prepared again instead of failing for good.**

### Fixed

- When the database connection drops while `put_page`'s dedup pre-check runs, the write is released and prepared again like any other lost connection. Before, the pre-check error lost its driver code, so the write ended `failed`/`storage_error` as an unexpected owner exception. A lookup error that is not a connection loss still fails the write closed. (#11956)
