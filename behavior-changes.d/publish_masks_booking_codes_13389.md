---
kind: breaking
exception: security
---
gbrain publish now masks the booking code after "confirmation" or "conf", where it used to replace the word before it and leave the code readable. Copies published before this version can show the code beside "on file": check trip and booking pages you shared, and publish them again. A line that looks like a booking confirmation but whose code cannot be masked for certain now stops the command with confirmation_required (exit 3) and names the line. Remove the code, or pass --publish-anyway to share the line as it is. Words such as "conference" are no longer replaced.
