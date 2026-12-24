---
important: data-loss
---
**Running an interrupted `gbrain migrate` again no longer loses links you added on the new brain, or keeps settings you removed.**

### Fixed

- Links and event entries that you added only on the new brain used to be deleted when you ran the move again. Now the move stops before it copies anything and names a page that has one. Save what you need, then use `--force`, which starts over. (#13345)
- A setting or an old page name that you removed since the first run is now removed from the new brain too, unless you changed it there. `--force` also removes such a setting. If the brain has takes and the setting decides who can read them, the move is still refused. Use an empty new brain then.
- The older copier now keeps each fact's trust level and the record of where it came from. If you changed a fact's trust only on the new brain, a second run stops instead of losing that.
- Tests now cover a move that is run again after its new database disappeared, and after pages changed in between. Both copy everything as it is now. (#13314, #13345)
