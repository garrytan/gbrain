**On the opt-in Rust engine, a brain with very many private pages opens a page quickly again and no longer keeps a processor busy.**

### Fixed
- With `"engine": "rust-next"`, the private pages of a folder stay out of Git, and the engine went through all of them with every page it opened and again every two seconds. In a brain with nearly 200,000 private pages a page took one to two seconds to open. It now works this out once after each change, and the same page opens in 20 to 70 milliseconds.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine gets faster; answers stay the same -->
