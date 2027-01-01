**A key you set in GBrain stays yours after you stop sending it to 1Password, also when 1Password's answer was lost.**

### Fixed
- After `gbrain creds 1password send --stop`, a key that had come from 1Password, was picked and was then set in GBrain could still be replaced or taken out of use through its item, if the answer to GBrain's last write never arrived. It is your own now, as after an answered write. Contributed by @DaCal90.
