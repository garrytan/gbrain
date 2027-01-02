**Programs that read saved pages back now have a documented format to rely on.**

### Documentation
- Since v0.60.895.0 `get_page` puts at least five backticks around quoted page text instead of three, and a parser that expected exactly three could no longer find the text. The MCP guide now gives a pattern that reads both, and shows how to check a save by its `revision` without parsing anything. A test keeps both working.
