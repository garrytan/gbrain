---
kind: fix
---
Connections created through the admin API (POST /admin/api/grants) now store every field of the grant that was asked for. Connections created with gbrain auth or gbrain mcp are unchanged. If you created one through the admin API with extra grant fields, compare it with gbrain mcp admin client <id> and set what differs with gbrain auth rescope --client <id>.
