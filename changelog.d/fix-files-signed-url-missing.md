**`gbrain files signed-url` refuses a path the storage backend holds no object for, instead of printing a URL that leads nowhere.**

### Fixed
- **`files signed-url` and missing objects** — `gbrain files signed-url <path>` signed whatever path it was given, so for an object that is not stored (a typo, a deleted object, a path from a stale list) it printed a URL and exited 0, and the link answered 404 to whoever opened it. It now checks the object first, as the `file_url` operation does since #4302, and exits 1 with a message when there is none.
