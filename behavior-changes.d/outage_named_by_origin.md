---
kind: fix
---
An error counts as a database outage only when the database raised it. An operation that loses its connection to a model or another service now answers with that failure (unavailable with reason ai_transient or ai_config, or internal_error), not database_error, and no longer points to gbrain db-repair. On a write, a model failure says that what the call had already saved stays saved, so read it before repeating. "Nothing was saved" with not_admitted: true is said only when no statement of the call reached the database, on PGLite too. Nothing to configure.
