**`gbrain secrets restore` now puts a wrongly hidden value back in the page's file too.**

### Fixed

- After a push hid a value that wasn't a secret, `gbrain secrets restore` changed only the database. The file kept its marker, a managed brain then refused every change to that page, and a sync could bring the marker back. The restore now finishes the file, and the next push can carry that value. This also works when the files are in `sync.repo_path`, and on another machine that shares the brain. (#13299)
- A file with other edits in it is left exactly as it is, and the restore says which step finishes it. Any other secret in the same push is still hidden. (#13299)
- A page that was already stuck is fixed by running `gbrain secrets restore <id>` again. (#13299)
- Running `gbrain repair secret-spans` a second time with more rules could write a new marker into an old one, and `gbrain secrets restore` then no longer found the old one. A marker is now never changed.
- Hiding a key inside a URL or a header also took the few characters around it, such as the `@` in `https://user:<key>@`, and replaced the same characters everywhere else: in the page's older versions, in the other unpushed files and in commit messages. Only the key itself is now looked for in other places.
- `gbrain repair secret-spans --no-embed` dropped the search vectors of parts of the page that never held the key. They now stay.

Contributed by @DaCal90.
