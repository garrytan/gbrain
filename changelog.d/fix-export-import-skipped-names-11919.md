---
important: data-loss
---
**Importing a gbrain export brings back every page, including ones named like `log` or `vendor/x`.**

### Fixed
- `gbrain export` followed by `gbrain import` lost pages called `log`, `index` or `schema`, and pages under `vendor`, `node_modules`, `dist`, `build` or `venv`, and the import reported `0 pages skipped`. The export now lists these pages in `.gbrain/export-skipped-names.json`, and the import brings them in. If a listed page is missing, the import fails and names it. Contributed by @DaCal90 (#11919, #11940).
- In any other folder, files with these names still stay out. `gbrain import` now names them with the command that saves each one as a page.
- `gbrain sync` still doesn't read files with these names. If you edit the file of a page that has such a name, sync now names it with the command that takes your edit.

**If you moved a brain with an export before this version,** import the old export again. The import names the pages it left out, with a command for each.
