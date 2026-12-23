**The example questions that `gbrain eval whoknows` ships with now use made-up people.**

### Fixed
- `test/fixtures/whoknows-eval.jsonl` holds ten made-up questions about invented people and companies, in the same format. Its header says where to put your own questions, `~/.gbrain/eval/whoknows.jsonl`, which `gbrain doctor` picks up. `gbrain doctor` and the tests give the same results as before.
