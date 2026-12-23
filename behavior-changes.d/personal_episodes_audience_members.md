---
kind: default
---
Local execution history now also turns on for a personal brain whose only other members are group chats or shared assistants (members of kind audience) with no token or OAuth client of their own. Before, each one counted as another person and kept it off. It starts with new events, records failed commands and corrections, and stays readable to the brain's owner only: a group chat that asks over a remote connection is refused. A second person, a token or OAuth client bound to a group chat, or access.serves set to several still keeps it off. To turn it off, run gbrain config set episodes.personal_default.enabled false.
