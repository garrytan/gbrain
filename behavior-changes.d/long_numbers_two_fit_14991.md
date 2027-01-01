---
kind: fix
---
A save fills in the last digits of a rounded long number, such as a post ID, only when exactly one number of the page's file fits. In 0.60.896.0 and 0.60.897.0 a changed list that held two IDs with the same rounded value could be saved with the wrong one of them. `gbrain repair long-numbers` follows the same rule: numbers for which two fit are listed as `places_disagree` or `several_fit` and stay as they are. If that repair was already applied, `gbrain repair long-numbers --class restore` previews taking it back.
