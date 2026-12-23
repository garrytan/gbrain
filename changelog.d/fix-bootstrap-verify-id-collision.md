**`gbrain bootstrap verify` no longer writes its test pages into another workspace's source.**

### Fixed
- **Test pages in the wrong workspace.** Two workspaces can end up with the same source id. `gbrain bootstrap verify` then gives this workspace a new id, but when it could not save that id, or could not check who had the old one, it carried on and wrote its test pages to the other workspace's source. It now stops before writing anything, reports the check as failed, and says how to choose a free id. It also checks that the new id isn't taken by another folder.
