### Align BEAM-10M gbrain-agent pin to gbrain v0.60.793.0

- Updated the unfrozen BEAM-10M 40-turn `bn10-agent` cell definitions in [eval/runner/q1/cells/definitions.ts](eval/runner/q1/cells/definitions.ts) and regenerated [eval/runner/q1/cells/bn10-cells.json](eval/runner/q1/cells/bn10-cells.json) from gbrain `v0.60.791.0` (`13e70cb42`) to `v0.60.793.0` (`e463caf11`) with the matching installed package hash, restoring the in-process pin check in [test/eval/gbrain-agent-proxy-f6.test.ts](test/eval/gbrain-agent-proxy-f6.test.ts) while leaving frozen historical cells unchanged.
