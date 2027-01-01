**`gbrain engine copy` goes on and brings its copy up to date while the Postgres brain is in use.**

### Fixed
- `gbrain engine copy` goes on after a stop although somebody saved to the Postgres brain meanwhile. Before, it refused with `source_changed` and wanted an empty folder, so a big brain in daily use had to be copied from the start.
- The same command, run again later, brings a finished copy up to date with what was saved, changed, marked private or deleted in Postgres, and compares it. It refuses, and changes nothing, once something was saved in the copy.
- A page in a copy is opened by exactly the name it has in Postgres, such as `notes/x.md` beside `notes/x`, or a name that is too long for a file. Before, the Rust engine opened the other page, or said there is none.
