---
kind: fix
---
A page date or a facts-table date written `05.06.2024` is now read day first (5 June, was 6 May), `15.06.2024`, `15/06/2024` and month names in 18 more languages are read instead of dropped, and text such as `end of 2027` is no longer 1 January. `05/06/2024` stays month first; `gbrain config set brain.date_order day_first|month_first` decides both. Stored page dates move only through `gbrain reindex-frontmatter` (preview, then approve); stored fact dates follow their facts table when it is next read, and `gbrain doctor --only effective_date_health` counts both.
