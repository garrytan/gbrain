**Accepted saves, deletes and purges are always written in the order they were accepted.**

### Fixed
- A change on `master` that was never in a release let a save of another page go ahead while an earlier write waited to be tried again after a database timeout. A page deleted and then saved under a new name could end up with no live copy. The change is taken out, and a test covers the order.
