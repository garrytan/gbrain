---
kind: fix
---
A serve --http tools/call scope refusal now lists the operation's base scope and its requiredScopes in the message, why, fix command, request-log error_message and broadcast event, so the printed rescope grants the missing scope. Operations without requiredScopes keep their exact refusal text.
