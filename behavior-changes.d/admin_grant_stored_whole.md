---
kind: fix
---
Connections created through the admin API (POST /admin/api/grants) now store every field of the grant that was asked for. Connections created with gbrain auth or gbrain mcp are unchanged. If you created one through the admin API with your own patch fields, run gbrain auth rescope --client <id> on the brain host: with no other flag it shows the stored grant and changes nothing. If something differs from what you asked for, run it again with the right flags.
