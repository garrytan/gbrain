**`gbrain recall <person>` names the same latest figure as your agent's `recall`.**

### Fixed
- When a page's facts table says 50, 40, 50 and then 60, and a reading that an older version left out comes back after the upgrade, `gbrain recall` names 60 as the latest again, also with `--limit 1`.

Contributed by @DaCal90.
