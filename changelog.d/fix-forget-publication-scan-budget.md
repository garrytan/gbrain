**`gbrain forget` no longer fails halfway on a large Postgres source when the fact has no entity.**

### Fixed
- **Forgetting a fact saved without an entity** — forget searches the whole source for the claim before the write and again inside it. The search may take 10 seconds, but the write stopped each statement after 5, so a search between the two limits passed before the write and then failed inside it with `withdrawal_capacity`, and the fact stayed. The search inside the write now has the same 10-second limit. (#13271)
