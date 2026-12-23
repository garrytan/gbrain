---
kind: fix
---
check_claims now reads a leading minus (ASCII hyphen or U+2212) right before a number or its currency symbol as the number's sign, so a claim whose number has the opposite sign of an allowed line conflicts instead of reading as supported. A hyphen after a digit or a letter (a range such as 10-12) or one followed by a space (a list bullet) is still not a sign.
