**Stop the persistence consumer before PGLite closes in the access-federated teardown.**

### Fixed
- The test now disposes the process-wide persistence consumer before disconnecting PGLite, so background polling and workers do not hold the 5 s close limit after the 25 MiB upload case.
