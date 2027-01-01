---
kind: fix
---
When an older version left long numbers rounded in the database and several in the page's file round alike, a save that adds, removes or edits a named entry keeps every digit in the file, and so do several edits in one save when the entries can be told apart. Where it isn't certain which number is meant, such as one of two taken out of a plain list, the save is refused with `invalid_params` and nothing is written; `gbrain repair long-numbers` puts the digits back in the database, and then the change goes through. 0.60.898.0 and 0.60.899.0 wrote the rounded number into the file in these cases.
