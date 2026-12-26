---
kind: fix
---
gbrain claims check and check_claims now read a minus sign right before a number or its currency symbol, so a draft that states 8% where the approved line says -8% is reported as a conflict instead of supported. Ranges such as 10-12 and 10%-12% and list bullets are read as before. Negative amounts written in words or in parentheses are still read as positive.
