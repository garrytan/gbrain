**Fresh init now stops on a failed setup migration, and fact dates no longer default to 2001.**

### Fixed
- `gbrain init` exits with code 1 when it reports a failed setup migration. A migration deferred to protect an existing file still allows setup to continue. Contributed by @Masashi-Ono0611 (#11697).
- `remember --ttl 7` and `--ttl "Dec 31"` now fail without saving a hidden, expired fact. Use `7d` for seven days or a full date such as `2030-12-31`. `recall --since 12/31` also asks for a complete date instead of silently widening the search. Existing facts are unchanged. Reported by @ArashNasrEsfahani (#11734).
