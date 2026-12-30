**`gbrain engine move` no longer refuses a brain that commits by itself while somebody keeps saving.**

### Fixed
- With Git durability on, gbrain commits a saved page a little later. A move that started in that moment stopped with "files that aren't committed as they are", and with an agent that saves all the time it did so again and again. Now such a page counts as on its way while the brain is copied. When the brain is closed, the move first finishes the commits and pushes that are still due, and then looks at every file once more, as before.
