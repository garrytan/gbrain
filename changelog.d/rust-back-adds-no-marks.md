**The way back from the Rust engine leaves no private mark on pages you never marked.**

### Fixed
- After `gbrain engine move` and `gbrain engine back`, a page made from one with an older label (`access: confidential` or `confidentiality: secret`) could be left with `visibility: private`, although nobody had marked it. If neither it nor anything it was made from was changed on the Rust engine, and no older page was purged there, it is now as it was before the move. In the few cases where `gbrain engine back` still marks such a page private, it names it. Reported by @DaCal90.
