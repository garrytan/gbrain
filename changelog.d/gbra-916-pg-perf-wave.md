**Large Postgres brains run managed sync, atom upkeep and Chinese, Japanese and Korean search faster, and paging through those searches no longer repeats a page.**

### Fixed
- A managed sync's last step and the atom upkeep's batch reads look rows up by an index instead of scanning every write receipt, so they stay fast on brains with hundreds of thousands of receipts (#10605).
- Counting the atom backlog on a managed brain reads each page's last completion by an index; it took seconds on a few thousand pages and now takes milliseconds (GST-4137).
- A withdrawal that applies to a whole source no longer sends every page back to the model: a page that holds none of the withdrawn claims keeps its earlier result (GST-4135).
- Paging through a keyless Chinese, Japanese or Korean search no longer returns a page twice because a recency boost moved it across a page boundary, and pages holding every word still come before pages holding only some (GST-4141).
- The migration that builds the request-window indexes stops with a clear message, instead of marking itself done, while another session is still building one of them (GST-4141).
- A Postgres brain reads its chunk-count estimate once at connect, so the first date-bounded search no longer waits for it (GST-4141).
- On a large Postgres brain, the page count of a Chinese, Japanese or Korean keyword search no longer runs at the same time as the search's own scan, which made the search miss its time limit, and on Postgres its statement stops when the reply stops waiting for it, never later than the configured keyword statement timeout, instead of scanning on after the command exits. On such brains the count can now be missing from the reply more often (#10613; thanks @HirotakeMachiyama for the measurements).

### Added
- Migration v345 builds three indexes online: `op_checkpoints_managed_atoms_page`, `persistence_requests_pass` and `persistence_requests_atom_run`. `gbrain repair request-indexes` and `gbrain doctor` know the two request indexes.
