**A Google contact, event or email thread that gets another name no longer stops its sync.**

### Fixed
- A page whose takes table stood below a dated entry (`gbrain takes add` puts it there) stopped every later Google sync once the item was renamed or moved: `connector_fence_below_timeline`. The table now goes along. A sync that already stopped goes on by itself; a held email thread goes on after `gbrain sources retry-held <source>`.
- Without managed writes, the second change to a Google item with an added tag was refused as an edit of its file.
- Without managed writes, a sync stopped between writing the renamed page and hiding the earlier one could leave both for good when the item had an added tag. The next sync that changes the item now leaves one page, with its tags.

Contributed by @DaCal90
