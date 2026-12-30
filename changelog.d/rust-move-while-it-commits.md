**`gbrain engine move` no longer refuses a brain that commits by itself while somebody keeps saving.**

### Fixed
- With Git durability on, gbrain commits a saved page a little later. A move that started in that moment stopped with "files that aren't committed as they are", and with an agent that saves all the time it did so again and again. Now such a page counts as on its way while the brain is copied. When the brain is closed, the move first makes the commits that are still due and then looks at every file once more, as before. The Rust engine pushes them with the next save.
- `gbrain engine back` hands on what the Rust engine knows about your remote before the old brain saves anything, also where Git's own record of the remote is gone. So the old brain's first push, too, waits for you when the remote's history was replaced.
