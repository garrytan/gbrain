---
kind: fix
---
While a gbrain serve holds a PGLite brain, every form of gbrain recall now answers through that serve with the facts, notes and exit code it gives with no serve running; it used to fail with `pglite_busy`. recall --question and --query refuse with `detail: read_env_differs=<names>` when a provider key or search setting differs between the two environments. The `pglite_busy` fix (and the same two-step plan in doctor, setup, gbrain_status and the migration refusal) no longer carries `kill <pid>`: its first step is `next: ask_user` with no `argv`, and `then` still holds the command to run once the user has closed the server.
