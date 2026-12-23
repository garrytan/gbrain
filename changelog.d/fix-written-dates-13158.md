**Dates such as `05.06.2024`, `15/06/2024` and `12 juin 2024` are now stored as the day they name, and gbrain tells you when a date could be two days.**

### Fixed
- A page's date and a fact's start and end dates now read month names in English and 18 other languages, and dates in numbers with a part over 12. Before, `juin 2024` was stored as 1 January, `15.06.2024` was replaced by the day the page was saved, and `end of 2027` closed a fact on 1 January 2027 (#13158).
- `05.06.2024` is now 5 June. Before, it was 6 May. `05/06/2024` stays 6 May. `gbrain config set brain.date_order day_first` or `month_first` decides both.
- While `brain.date_order` is unset, `gbrain sync` and `gbrain doctor` name the dates that can be read as two days and show both. They also name dates gbrain can't read and dated lines the timeline skips.
- A fact whose end date can be two days stays open until the later one.

### Upgrading
- Stored page dates don't change by themselves. `gbrain doctor` counts pages stored under another day than they say, and `gbrain reindex-frontmatter --dry-run` lists the pages with the old and the new day before you approve it.
- Stored fact dates are corrected when gbrain next reads that page's facts table. `gbrain doctor` counts them before that.

<!-- behavior-change: written_dates_day_first_13158 -->
