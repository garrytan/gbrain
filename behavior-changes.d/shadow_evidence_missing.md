---
kind: fix
---
Rust engine shadow evidence that lost ledger rows no longer counts toward swap readiness. A shadow child that died before it signed out, or whose ledger append failed, leaves a record, and gbrain engine shadow status then reads "evidence missing" with the reason; the swap plan reads criteria 2 to 6 as missing until you reseed (stop shadow mode, gbrain engine shadow seed --reseed, then gbrain engine shadow start), which starts the shadow days again. A privacy check that could not judge the first Rust answer now stays open unless it is asked again clean and complete, so on a busy brain check 6 can pass up to 7 days later. The shadow comparator version moves to 8, so a running shadow starts a new evidence epoch and its shadow days and read counts start again.
