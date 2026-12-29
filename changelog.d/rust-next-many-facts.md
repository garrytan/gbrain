**Remembering something on the opt-in Rust engine stays quick when many facts are on one page.**

### Fixed
- Facts that are about nobody in particular gather on the page `memory/unattributed`. Each new one took longer the more were there, up to 1.6 seconds with 5,000 facts, and other saves waited for it. It takes about 0.27 seconds now, and no longer grows with the square of their number.
