**`gbrain autopilot` asks before it embeds a large backlog, and goes on importing for free until you answer.**

### Changed
- **Autopilot's own embedding follows `sync.cost_gate_min_usd`** ($0.50 unless you changed it). At or below the amount it embeds by itself, as before. Above it, or when the model has no known price, it imports every file without cost and waits for your yes. Until then search finds words in the new files, but not meaning.
- **The question reaches you through your agent.** `gbrain doctor`, `gbrain autopilot --status` and a notice in your agent's next session name the number of files, the estimate and the command that says yes.
- **`gbrain autopilot embed` is that yes.** It works while autopilot holds a PGLite brain, and autopilot starts to embed in its next cycle. A yes counts up to 1.5 times the estimate you saw; a larger backlog asks again.

Embedding you start yourself (`gbrain sync`, `embed`, `import`, `dream`, setup) is unchanged. To be asked never, and let autopilot embed any amount: `gbrain config set sync.cost_gate_min_usd off`.

See [when GBrain asks first](docs/operations/spend-controls.md#when-gbrain-asks-first).

<!-- behavior-change: autopilot_asks_before_large_embedding -->

Part of #14386
