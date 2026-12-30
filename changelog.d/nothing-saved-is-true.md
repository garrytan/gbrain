**A write says "nothing was saved" only when nothing was.**

<!-- behavior-change: outage_named_by_origin -->

### Fixed
- An operation that had saved something and then lost its connection to a model or another service was told that the database was out of reach and, on PGLite, that nothing was saved. It now names the service that failed, says that what it had already saved stays saved, and asks to read that before the call is repeated.
- On PGLite a call that sent something to the database never says that nothing was saved.
- A command that ends on such an error no longer advises `gbrain db-repair`.
