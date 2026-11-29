**A remote caller on the Rust engine now reads only the sources it may read through the first set of guarded reads.**

### Fixed
- The guarded remote reads of a page, a fact, a source or a link answer only what the connection's sources allow. A read the connection may not make gives the same empty answer the member would get for a page that does not exist, and a link whose origin lies outside the caller's sources is not counted.
- The page-id reads guarded by `remote-arg-scope.ts` read nothing when the call carries no member claim.

### Changed
- Other remote reads are not guarded yet, and the multi-user server stays owner-only until they are. New tests pin the rule on the served brain, and the multi-user server design now states the readable-target rule, the empty answers and the two-read gap. Two known limits remain. These guarded reads answer empty when the call's member claim lists more than 256 sources; a remote context pack bound to one non-default source omits the default-source core block.
