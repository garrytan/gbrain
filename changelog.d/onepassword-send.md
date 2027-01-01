**Keys saved in GBrain can go to your 1Password vault too, if you pick them.**

### Added
- **From GBrain to 1Password.** `gbrain creds 1password send` lists the saved keys by name, and `gbrain creds 1password send openai:default` sends the ones you name. From then on a change here changes the item there, and a removal here moves the item to 1Password's archive. Nothing else ever goes. Needs a service account with "Read & write" access; with a token that may only read, keys still come in and the status says what is missing.
- A key that was changed on both sides stays as it is on both, until you say which one counts: `gbrain creds 1password keep openai:default --from gbrain` (or `--from 1password`).
- The dashboard's API has both calls, `/admin/api/v1/onepassword/send` and `/keep`.

### Changed
- A key imported with `gbrain creds import` counts as set by hand, also when it came from 1Password on the other computer.
