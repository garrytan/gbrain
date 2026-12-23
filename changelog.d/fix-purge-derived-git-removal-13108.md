---
kind: fix
---
Purging a page now removes committed files for cascade-hidden derived pages from the working tree and current Git HEAD (earlier commits keep the content) while preserving locally edited derived files and newer unimported Git revisions of derived pages, and `gbrain doctor` distinguishes purge-cascade and permanently purged files when reporting blocked unindexed files.
