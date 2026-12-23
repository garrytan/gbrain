---
kind: fix
---
On a brain with managed writes, `gbrain import` now exits 10 instead of 0 when files were accepted but aren't saved yet, and `--json` says `status: partial` with their number in `pending`; they used to count as `unchanged`. Nothing is lost: run the same import again until it exits 0. A script that treats every non-zero exit as a failure should treat 10 as "not finished yet".
