**A Rust brain refused for a newer keyword index is left exactly as it was, and a save no longer stalls on checking many finished keyword records at once.**

### Fixed
- Opening an older-format Rust brain whose keyword index came from a newer build used to upgrade the brain's format before refusing it, so the newer build could no longer open its own brain. The open now refuses first and writes nothing.
- On the single-writer Rust store, one save could check hundreds of finished keyword records in one go (over 250,000 key reads in a debug-build probe) while holding the writer. A save now checks at most 8,192 keys' worth and leaves the rest for the next saves.
- Switching a Rust brain from one writer to several used to make the first save fold up to 512 waiting keyword records in one go (two saves at once took over 8 seconds each in a debug-build probe). The open now works through that backlog in small steps first, and other saves can still go ahead while it runs. The open itself takes longer once: about 3 seconds on a debug build with a full backlog.
