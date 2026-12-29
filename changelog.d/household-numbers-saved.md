**A household record with a phone, account or card number in it is saved like any other.**

### Fixed
- A reminder such as "Ask the front desk, 5550123456" was refused as an account number (`account_number_key`), and with managed sync that one file stopped every later sync of its source. Numbers are now saved as written, on every way to save a record. Who may read a record doesn't change. Reported by @DaCal90 in #13982.

<!-- behavior-change: household_numbers_saved -->
