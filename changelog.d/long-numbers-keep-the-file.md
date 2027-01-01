---
important: data-loss
---
**A save no longer shortens long numbers that the page's file still has right.**

<!-- behavior-change: long_numbers_whole_or_stop_15139 -->

### Fixed
- **Adding, removing or editing an entry beside alike long numbers keeps them whole.** An older version had rounded long numbers, such as SIM card or post IDs, in the database, while the page's file still had every digit. When several of them differ only in their last digits, 0.60.898.0 and 0.60.899.0 wrote the rounded ones into the file too, as soon as you added or removed one in a list by name, added a card to a list beside another field, or edited two entries in one save. Those saves keep every digit again.
- **Where it isn't certain which number is meant, the save stops instead of shortening one.** This happens when you take one of two alike numbers out of a plain list, or put another in its place. Nothing is saved. Run `gbrain repair long-numbers` and then `--apply`, and the same change goes through with every digit. A save never picks a number by itself.

Did one of these versions already shorten numbers in a file? The file's older commits still have them, and `gbrain repair long-numbers` finds them there.

Contributed by @DaCal90
