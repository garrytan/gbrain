---
important: data-loss
---
**A one-off `gbrain sync --strategy` no longer soft-deletes pages your stored strategy keeps, and three maintenance stalls are fixed.**

### Fixed
- A sync run with a narrower one-off `--strategy` than the source's stored one no longer soft-deletes pages the stored strategy still selects when their files change. A file deleted from Git is still retired.
- The nightly dream cycle no longer stops when a day's summary counts more than 10,000 pages. The summary records input links for the pages it lists, and its trust tier still comes from every page it counts.
- A duplicate page whose slug is the file's raw stem (`notes/example-` for `notes/example-.md`) no longer leaves a hold that no repair can clear. Sync now heals it into the page the path names when both pages are verified duplicates with no access restriction, and holds the file for a person otherwise.
- A small managed sync no longer opens one database transaction per owned source to sweep old body segments. It sweeps up to 100 sources per write.
