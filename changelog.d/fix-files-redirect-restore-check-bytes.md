**`gbrain files redirect` no longer deletes a file whose stored copy is another file, and `gbrain files restore` no longer writes another file's bytes in its place.**

### Fixed
- `gbrain files mirror <dir>` stores each file under its path relative to `<dir>`, so two mirrored folders that hold the same relative name share one stored object. `files redirect` deleted the original once an object existed under its name, even when that object held the other folder's file, and `files restore` wrote whatever the object held. Redirect now deletes an original only when the stored object has the same SHA-256, and restore writes only bytes that match the hash in the pointer (pointers written before hashes were recorded restore as before).
