**Agents can read Granola meetings through `gbrain services`, even while Granola doesn't mark which of its tools only read.**

### Added
- GBrain Connect only lets an agent use tools that the service marks as reading. For `https://mcp.granola.ai/mcp`, the nine tools Granola's own help page called read-only on January 2, 2027 count as reading too, as long as Granola marks none itself.
- Everything else at Granola stays refused: tools its page says write, even if one came with a reading mark, tools marked as writing, and tools the page doesn't name. As soon as Granola marks one tool as reading, only its marks count. No other service has such a list, and there is no setting for it.

### Changed
- When a connected service lists the same tool name twice, an agent may use it only if both entries are marked as reading.
