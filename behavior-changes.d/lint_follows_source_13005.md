---
kind: fix
---
gbrain lint, typed by hand on a folder inside a registered source, now reads only the files that source syncs, as the nightly run does. README.md, skills and files in sync.exclude are no longer listed or changed there. A single file you name is still linted, and so is every file in a folder that belongs to no source. On a managed brain, --fix now changes the page and the file together instead of stopping with writer_coordinator_required.
